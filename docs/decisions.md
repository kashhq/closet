# Decisions

Dated decisions, their rationale and the gotchas they carry. Newest last (devkit's docs-check;
the union merge appends); the 2026-10-13 block predates that rule and reads newest first. The
older history lives in `docs/PROJECT_LOG.md`.

## 2026-10-13 — Tier budgets and floors through devkit's tier guard

**Why:** `scripts/ci/budget.sh` and `scripts/ci/test_floor.py` were closet's copy of what five repos built separately; devkit 4f5f282 ships the one implementation (`devkit/bin/tier_guard.sh`).
**Decision:** ci-unit, ci-db and ci-e2e run under `$(TIER) <tier> --budget … --floor vitest=…|playwright=… -- <cmd>`; both scripts, the JSON reporters and `build/test/` are gone, and the floor reads the runner's summary line (tests that ran, as test_floor.py counted). `CI_BUDGET_ENFORCE` is now `TIER_BUDGET_ENFORCE`. Budgets 60/180/180 and floors 1486/4472/10 are unchanged.
**Consequence:** each tier prints one `TIER <tier>` line and writes `build/metrics/tier-<tier>.json` beside `statements.json`. Measured under the lock, 4 workers: unit 1498 tests in 5 s, db 4489 in 103 s, e2e 10 in 17 s.

## 2026-10-13 — devkit 4f5f282: union-merged decisions log, tier names, one tier guard

**Why:** devkit 4f5f282 adds three guards (`docs/decisions.md merge=union`, `ci-<tier>-<area>` target names, no privileged port in a non-root image) and `bin/tier_guard.sh`, the fleet's one budget-and-floor runner.
**Decision:** sync, then adopt in this PR: the union line in `.gitattributes`, and the tier guard in place of closet's own budget and floor scripts (next entry). closet's targets already follow the naming rule and its image runs as root, so neither of the other guards asks for a change.
**Consequence:** two PRs that each append a decisions entry no longer conflict on rebase.

## 2026-10-13 — /health/live and /health/ready

**Why:** `observability.md`'s health contract: closet answered `/healthz` `{status: "ok", version}` checking nothing, the image had no `HEALTHCHECK`, and the smoke's probe could only run `--live`.
**Decision:** `src/web/health`: `/health/live` checks nothing (the PWA heartbeat moves to it, so a down database never reads as offline); `/health/ready` checks `database` + `migrations` (required, one statement under 3 s: the newest recorded migration against this build's) and `cron_jobs` + `cutout_queue` (optional, as locus and Orbit: every page serves without them, and a restart loop would cost the household the app). A timer's hung run is the one way it stops, so `JobRoster` reports a run in flight past 30 min. `/healthz` is the ready handler, for cached clients. Rate-limited per address as the convention says (`HEALTH_LIMIT`, one checker for both paths): closet has no in-container proxy and `TRUSTED_PROXIES` covers Caddy, so no delta. Dockerfile `HEALTHCHECK` on `/health/ready` via node's fetch; the smoke polls it and probes `--live /health/live --health /health/ready`.
**Consequence:** production's container reports health from the next deploy; homelab still has to add the `autoheal: "true"` label (and `pids_limit`, `no-new-privileges`). The image still runs as root (a separate change: the data volume's ownership). Remove `/healthz` once no phone HEADs it (its requests have no access line; the Caddy log shows them).

## 2026-10-13 — Lean test suite: budgets per tier, ten e2e scenarios, migrations once per run

**Why:** the owner directive ("a FAST, lean, useful test suite", 2026-10-13) and the gate's clock: the db tier took 278 s (1479 unit and 3036 integration tests, the latter in 136 files, every file migrating its own database and hashing passwords at bcrypt cost 12) and the e2e tier 356 s (61 Playwright files, 220 chromium tests, most re-proving what the integration tier already proves or what only a phone shows). Specs of shipped migrations tested frozen SQL that no change of ours can break.
**Decision:** budgets in the Makefile (`scripts/ci/budget.sh`: unit ≤ 60 s, db ≤ 180 s, the owner's tier budget: the gate runs it beside e2e and the image build, 160 s there against 83 s alone; e2e ≤ 180 s) with collected-count floors (`scripts/ci/test_floor.py`; UNIT*FLOOR/DB_FLOOR/E2E_FLOOR). Infrastructure first: `PASSWORD_HASH_ROUNDS` (4 in every test tier; refused under 12 when `APP_ENV=production`) and one migrated template database per run (`closet_tpl*<hash of drizzle/>`, cloned per spec file; `test/support/scratch-database.ts`). Then the cuts: the 14 shipped-migration specs and `migrateBefore`(53 tests); Playwright from 61 files to ten scenarios, one per file (login, add from a photo, style an outfit, plan on the calendar, wear and wash, a trip, a shared wardrobe, the offline shell, the worker's update, the image cache across sessions);`screenshots.spec.ts`becomes`make screenshots`, off the gate; the calendar-date sweep keeps boundary years. The gate's image job now runs `ci-image`then`ci-smoke`.
**Consequence:** measured on the Mac under the gate's lock, 4 workers: unit 1486 tests in 11 s; db 1486 + 2986 tests in 83 s (was 278 s); e2e 10 scenarios in 14 s (was 356 s). The floors are those counts. Gotchas fixed on the way: `metrics.spec.ts`'s app_info read whatever commit an earlier `npm run build`left in`public/build.json`, so the db tier failed after an e2e run (it pins APP_VERSION now); Chromium logs a refused login's 401 page as a console error, which the login scenario now expects by name. The worker's stale-page, warm, install and push-settings behaviours lost their browser specs and are verified on the phone before a feature is called done (`test/AGENTS.md`); a migration with a data fix is proved by hand on production-shaped rows in its PR (`src/db/AGENTS.md`). References to retired specs in docs and comments are marked `(retired 2026-10-13)`.

## 2026-10-13 — Observability contract 2: job ids, app_info and db-statement metrics, no-console, request_id in error bodies

**Why:** `observability.md` asks for a `<kind>-<12hex>` id per background run with its `parent_request_id`, `app_info{version}` and `http_request_db_statements`, the `logger` field name, no console in app code, `request_id` in every error body, and devkit's `contract_probe.sh` in the smoke. #381 left these open.
**Decision:** one async store holds a request or a job (`runAsJob`); a job replaces the request, keeping its id as parent. Timer runs are `cron-`, cutout photos `cutout-`. The cutout's parent survives the database queue in a new nullable `file.cutout_request_id`, set where a row enters the queue. Statements are counted by Drizzle's logger hook in the caller's context, proven equal to node-postgres's count. `make ci-db` writes `build/metrics/statements.json` from `recordQueries` blocks only (decision H). `context` became `logger`: nothing in homelab reads it.
**Consequence:** Loki queries on `context` must use `logger`. The smoke probes `--live /healthz`; `--health` waits for `/health/ready`. No ratchet reads `statements.json` until closet's `ci-metrics` lands. Push and MCP outcome words are unchanged (owner decision pending).

## 2026-10-13 — Observability contract: bare sha7 version, JSON logs with request ids, Bugsink environment

**Why:** `observability.md` names one version string (the bare sha7), JSON log lines, a 12-hex `request_id` joining a reply, its log lines and its Bugsink event, and an explicit `environment`. closet reported `sha-<7>`, wrote pino-pretty to Loki, had no request id, and sent smoke boots to Bugsink as `production` (NODE_ENV).
**Decision:** `APP_VERSION` is the bare sha7 (owner decision E); only the image tag keeps `sha-`. `LOG_FORMAT` `json` (default) or `text`; JSON is a sync multistream, since a worker with two targets drops lines whose `level` is a label. One async context (`src/request-context.ts`) carries the id and the request timing; pino's mixin and the tracker read it. `APP_ENV` (production|dev|gate) is the tracker's environment. Job outcomes keep `discarded` and `interrupted` (owner decision C, a Convention delta); errors and timeouts are `failure`.
**Consequence:** Bugsink releases change from `sha-<7>` to `<sha7>` at the next deploy. No Dockerfile `HEALTHCHECK` yet: nothing reads closet's container health (homelab compose has no healthcheck or autoheal label); it lands with `/health/ready`. Still open: `logger` field name, job ids, `app_info`, push/MCP outcome words.

## 2026-10-13 — Docs-check and git hooks via devkit; area docs become AGENTS.md

**Why:** the 36 area docs were real `CLAUDE.md` files, which only Claude Code reads, and closet kept its own docs check (`scripts/claude-md.ts`) and hook runner (`scripts/git-hook.ts`) beside devkit's copies of both. The pre-commit hook ran the integration tier against pgvault-dev, and pre-push ran Playwright on a push to `main`.
**Decision:** every area doc is `AGENTS.md` with `CLAUDE.md -> AGENTS.md`; live references name `AGENTS.md` (history docs keep their wording). `make docs-check` (devkit, in `ci-quick`) owns the pair rule and the 30/16 KB caps; closet's one extra, the root's area index, moved to `scripts/ci/docs_rules.sh`. Hooks are devkit's templates: pre-commit `ci-quick`, pre-push `ci-unit` (`scripts/ci/hooks.conf`); `make install` sets `core.hooksPath`, and the npm `prepare` script no longer does.
**Consequence:** hooks need neither Postgres nor a browser; the integration tier and e2e run only in the gate. `npm run check` no longer includes a docs check. A new area doc must be added to the index and as a pair, or `ci-quick` fails.

## 2026-10-13 — Release identity: APP_VERSION baked into the image, ship tags from CI

**Why:** the image named its build three ways (a full sha in `public/build.json` for the error tracker, package.json's frozen `0.5.1` on /about and MCP, semver tags from `tag-release.yml`), and `/healthz` named none, so nothing said which build production runs.
**Decision:** one string, `sha-<7>`: `ci.yml`'s publish job passes `APP_VERSION` once; the Dockerfile's final stage holds `ARG`/`ENV`/`LABEL org.opencontainers.image.version`; `/healthz` answers 200 `{status, version}`; compose never sets it (`make release-check`). Only that job moves `latest`, then tags `ship-<date>-<sha7>`. `tag-release.yml`, the `v*` trigger, semver and date image tags are retired. The Dockerfile moved to the root (devkit's checks read only that one). Renovate replaces Dependabot.
**Consequence:** the error tracker's releases change from full shas to `sha-<7>`. The beacon accepts any `[A-Za-z0-9._-]` release. The builder stage no longer takes the commit, so `npm run build` stays cached across commits.

## 2026-10-13 — PR gate moves in-repo via devkit; strict protection off

**Why:** the gate was a closet-only script outside the repo, posting three per-job statuses, updating branches for strict protection and merging on its own. Its scratch databases lived on the shared pgvault-dev. Its path map also sent `test/support/**` to the browser job only, skipping the integration tier that imports it.
**Decision:** devkit's shared skeleton (`make gate PR=<n>`) runs this repo's Makefile `ci-*` targets from `scripts/ci/gate_plan.sh` and posts one `local-gate`. Protection requires `local-gate` + `codex-review` with strict off. The merge queue merges only when the head and `main` it gated are still current, pinned with `--match-head-commit`. That is the guarantee strict gave, without update-branch or carrying `codex-review` over. Tests run on a throwaway Postgres 18 container (`devkit/bin/throwaway_pg.sh`), never pgvault-dev. Fork PRs are refused (public repo; `GATE_ALLOW_FORKS` stays 0).
**Consequence:** a hand merge in the UI can use a `local-gate` from an older `main`; its description names that `main` ("Passed on main abc1234"). Coordinators never enable auto-merge. A check changes in the Makefile, never in the plan or `ci.yml`.

## 2026-10-13 — devkit e7b19d7: hook steps scoped by changed paths, standard docs set

**Why:** devkit e7b19d7 fixes the gate log race, scopes hook steps from one fleet layout table, and adds docs-check rules 6-10 (standard README sections, dated decisions, real `make` targets and links), warning until 2026-11-15.
**Decision:** sync with no `scripts/ci/hooks.conf` change; closet's layout needs no override. A docs-only commit skips `ci-quick` and `ci-unit` and the hook runs `make docs-check` itself; any other change runs every step as before. The README gains Architecture, Deploy and Documentation sections that point at the existing docs.
**Consequence:** a docs-only commit or push checks only the docs locally; the gate stays authoritative. `docs_check.sh` reports no warnings under a 2099 date, so the 2026-11-15 flip needs no closet change.

## 2026-10-14 — db tier under budget: integration workers share their module graph

**Why:** `make ci-db` ran 173–176 s in the gate against its 180 s budget (78 s solo). A third of its CPU was each of 122 integration spec files importing the app's module graph afresh (about 1 s each), plus a cold first boot per process.
**Decision:** the integration project runs `isolate: false`, overturning the 2026-09-25 rule whose blocker (config read from env at import) `createApp(config)` removed. Route tables move to `authorization-<group>.routes.ts` (Vitest never re-imports a test file); `createApp`'s `onRoute` option replaces the coverage spec's `fastify` mock; eslint bans `vi.mock`/`doMock` in `test/integration/`; `shared-worker-setup.ts` restores timers, envs and globals per file. The fixed 5 s lock and stop timeouts stay: production constants, idle not CPU.
**Consequence:** solo 78 s → 45 s; gate 173–176 s → 51 s (56 s beside e2e and an uncached image build). Budget 180 → 110 s; floors unchanged (4489 ran). Proof of no leak (#387): one-worker and two shuffled runs gave the isolated run's outcomes per test and its `statements.json` byte for byte.

## 2026-10-15 — devkit 51a7bb5: one path classification for hooks and gate

**Why:** devkit 51a7bb5 moves the fleet's path table into `bin/_paths_lib.sh`, shared by the hooks and the gate, and adds `devkit_default_gate_plan`; a devkit-only change is now "tooling".
**Decision:** sync with no hooks.conf change (the hooks treat tooling like other, so local steps are unchanged), then convert the gate plan to the default (next entry).
**Consequence:** the tier guard's git-root lookup now ignores a hook's exported `GIT_DIR`, so `build/metrics/` always lands at the checkout root.

## 2026-10-15 — Gate plan on devkit's default; closet's db/e2e rules in gate_plan_extra

**Why:** every devkit sync ran db + e2e (~4–5 min) because the old plan's own path loop called `devkit/` app code; devkit 51a7bb5 classifies those paths as tooling.
**Decision:** `scripts/ci/gate_plan.sh` declares QUICK (`deps` + `quick`), DOCS and IMAGE (`GATE_AREAS_IMAGE=""`, image paths only) and calls `devkit_default_gate_plan`. db and e2e stay closet's per-path rules in `gate_plan_extra`, not BACKEND/E2E groups: all of closet is the fleet's "other", and an area group would run both tiers for a Playwright-only or `.github`-only change.
**Consequence:** docs-only runs docs-check without `npm ci`; devkit-only runs deps + quick; a change to devkit's contract probe runs the image job (it ran db + e2e and no image before). The image job now runs before db and e2e. The plan is read from the invoking checkout, so the PR that changes it is gated by `main`'s copy.

## 2026-10-15 — The image runs as uid 1000; readiness checks storage is writable

**Why:** delivery.md / observability.md want non-root images, and closet's ran as root. Its two runtime directories are host mounts that keep the host's ownership, so a non-root image on a root-owned one is Orbit's port-80 outage class: the Mac smoke passes, production breaks. Measured against the code, a root-owned DATA_PATH already crashed the boot (a bare EACCES from opening app.log), while a root-owned MODELS_PATH would have read `up` and failed only the model download.
**Decision:** `USER node` (node:22-slim's uid/gid 1000) after chowning only `/app/data` and `/app/models`, the process's only runtime writes (HOME `/home/node` is already its own). `src/storage-probe.ts` (a real create + unlink, not mode bits: the data share is NFS squashed to the NAS admin) feeds a required `storage` check on `/health/ready` (cached 5 s) and main.ts's refusal of an unwritable DATA_PATH, both naming the chown. The smoke boots on Docker volumes (a macOS bind mount lets every uid write) and proves uid 1000, then a root-owned data volume (boot refused) and a root-owned models volume (503, `storage` down).
**Consequence:** deploy ORDER: closet autodeploys `latest` from main, so the owner chowns the production host's `/srv/docker/closet/models` to 1000:1000 and proves both directories writable as uid 1000 (`docs/operations.md#permissions`) BEFORE this merges; then `docker exec closet id -u` is 1000 and an upload works. homelab's compose comment "The image runs as root" changes with it.

## 2026-10-16 — Metrics ratchet: ci-metrics on devkit's collectors; coverage stays in vitest for now

**Why:** owner decision C4 puts closet's static numbers and coverage under devkit's ratchet (devkit f756b39), so a PR can only leave them as good as `main`.
**Decision:** `scripts/ci/metrics.conf` runs `ts.mjs` over `src` (scope `backend`, area `other`: cyclomatic, cognitive, knip, cycles) and `jscpd.mjs` over `src`; `docs/metrics/ratchet.json` holds every key they emit at today's value. No bundle key: the build is tsc, not vite. `knip.jsonc` declares the entry points and importmap names knip cannot see, so `dead.*` counts dead code. The four tools are pinned exactly, as in finplat.
**Not yet:** coverage. Its report comes from `ci-db`, which skips `.github`-only, Playwright-only and tooling PRs, while devkit runs every collector on any `other` or `tooling` path. A coverage collector would then fail for a missing report. The vitest thresholds keep gating coverage until devkit can skip a collector whose producing job did not run. The same gap keeps `statements.*` (from `ci-db`) and `audit-pages` statements untracked.
**Consequence:** `make ci-metrics` takes about 30 s, almost all of it two type-aware eslint passes. It is the gate's last job on every non-docs PR, devkit syncs included.

## 2026-10-16 — devkit 8236095: knip's unused files counted; closet's bound of 0 holds

**Why:** devkit #36 fixes `ts.mjs`, which read a `files` array knip 6 no longer fills, so `dead.*.knip_files` was 0 everywhere.
**Decision:** sync. Re-measured with the fix, closet's `dead.backend.knip_files` is still 0 (`knip.jsonc` declares every entry point), so the bound merged in #391 stands; no rebaseline.
**Consequence:** a new unreferenced file under `src/`, `scripts/` or `test/` now fails `ci-metrics`; declare a real entry point in `knip.jsonc`, never to hide one.

## 2026-10-16 — Coverage moves into the metrics ratchet (C4); vitest thresholds deleted

**Why:** decision C4 wants one place to gate coverage. devkit f6bf01f lets a collector name the gate job it reads (`job:db`), so it is SKIPPED, not failed, when the gate skips db (`.github`, Playwright-only, tooling PRs).
**Decision:** `make ci-db` adds the `json-summary` reporter. The `cov` collector (`job:db`) turns it into `coverage.backend.lines` 97.43 and `branches` 92.36, both today's values, direction higher. The four vitest thresholds are deleted. Functions and statements are no longer gated: the fleet key set is lines and branches, statements track lines, and functions jitter (two runs differed by one function in `src/db/client.ts`; lines and branches were identical).
**Consequence:** a coverage drop fails `ci-metrics`, not `test:cov`, and `ci.yml`'s db job no longer gates it. The bounds and the conf are `other` now and run db only (`gate_plan_extra`), so the coverage keys are measured, not skipped. `statements.*` and `audit-pages` stay untracked.

## 2026-10-16 — Layer direction through devkit's layer guard; knip and jscpd bases

**Why:** closet's layering was lint-only and covered the pure layers; nothing held db below web or metrics below db. devkit f7ee75e ships `bin/layer_check.py` and the collectors' base configs.
**Decision:** `scripts/ci/layers.conf` declares src/ bottom-first (shared, infra|pure, metrics, db, cutout, web, maintenance, seed; entries on top) as the code obeys it today. `make layer-check` joins ci-quick and the `layers` collector (`repo`, so a conf-only PR is measured) gates `coupling.backend.layer_violations` at 3: metrics imports the auth cookie name, the token prefix and `isWarmRequest` from web, each a `known` line with its fix. `db/schema.ts -> cutout/state.ts` is an `allow`: a constant module that imports nothing, taken as the schema takes the pure layers' enums. ESLint keeps the package bans.
**Consequence:** `--knip-base` drops four knip.jsonc lines; `--base` gives jscpd the spec exclusion closet never had, so clones fell 45 to 33 and the percent 0.5 to 0.43 (tightened, with branches 92.37).

## 2026-10-16 — Convention deltas declared

**Why:** the fleet matrix (2026-10-16) found three deliberate gaps with no line under `## Convention deltas`: no pull-request job in Actions, a scheduled `nightly.yml`, and the own image smoke instead of devkit's `boot_image.sh`. `job_last_success` sat in an "open gaps" note. The docs diet also limits root AGENTS.md to the standard H2s.
**Decision:** declare the three as deltas. The PR gate is `local-gate` (2026-10-13). The nightly runs the page audit, Lighthouse, the real cutout model and WebKit, which no PR should wait for. `scripts/smoke-image.sh` boots on the host network (`boot_image.sh` uses a private one) and still runs devkit's `contract_probe.sh`. `job_last_success_timestamp_seconds` and the push and MCP outcome words go under `## Deliberate exceptions`. Conventions, Changing the schema, Deployment and Gotchas become H3s, verbatim. One-off audits and superseded plans move to `docs/reports/`, while plans cited from source stay in `docs/plans/`. `docs/deployment.md` becomes `docs/operations.md`.
**Consequence:** the fix hints in the storage and health checks now name `docs/operations.md#permissions` and `#health`. `ci.yml`'s comment still names `docs/deployment.md` until the next workflow change. A new plan cited from code is linked from README.

## 2026-10-16 — Statement budgets join the ratchet at tolerance 0

**Why:** `make ci-db` already wrote each route's statement maximum, but into build/metrics/, which metrics_collect.sh clears, and no collector read it: an N+1 regression passed the gate.
**Decision:** the fixture writes `build/statements.json`; devkit's shared collector `devkit/metrics/statements.py` (decision H) validates it into `statements.<METHOD>:<route>` keys, `job:db` in scripts/ci/metrics.conf, `--min-routes 87` (today's count). The 87 keys were seeded by a rebaseline that moved no other bound.
**Consequence:** one more statement on any pinned route fails ci-metrics. A route that legitimately needs more is a bound edit in docs/metrics/ratchet.json with the metrics-rebaseline label; a new recordQueries route raises --min-routes in the same PR.

## 2026-10-16 — Scorecard sync: sizes, fan-out and vulnerabilities measured; secrets guard in ci-quick

**Why:** the scorecard's T2, T4 and T11 rows had no number in closet: file size, module fan-in/out and dependency advisories were unmeasured, and nothing stopped a committed credential.
**Decision:** devkit main's `size.py` and `vuln.py` collectors plus `--fan` on ts-backend, all area `other` (all of src/ is other). size and coupling bounds were seeded at today's values (max_lines 2295, over_600 15, fan_in 122, fan_out 36); vuln is report-only (the ratchet never tracks it: it needs network). `make secrets-check` runs in ci-quick; `scripts/ci/secrets_allow.txt` names the page audit fixture's fake signing key.
**Consequence:** a file growing past its bound or a new 600-line file fails ci-metrics. Today's OSV hits (1 critical, 10 high) are fixed in a separate runtime PR the owner merges.

## 2026-10-16 — Dead exports deleted; knip_exports bound tightened

**Why:** knip reported 200 exports and types no other module imports, so the scorecard's T3 (dead code) read F and every new unused export hid among them.
**Decision:** 187 lost only the `export` keyword (each is used inside its own file). Ten e2e helpers orphaned when PR #383 cut the e2e specs were deleted. Three `as const` arrays read only to derive a type (GARMENT_PROPERTIES, the forecast's CONDITIONS, FIT_PROBLEMS) became plain union types. Nothing went into knip's ignore list.
**Consequence:** `dead.backend.knip_exports` is bound at 0. Export a symbol in the same change that imports it from another module; a test needing an internal goes through the module's public behaviour.

## 2026-10-16 — Layer debt paid: metrics never imports web

**Why:** three `known` lines in `scripts/ci/layers.conf` let src/metrics reach into src/web for the session cookie's name, the personal token prefix and `isWarmRequest`.
**Decision:** the two credential names move to `src/credential-names.ts` and the warm marker (header + `isWarmRequest`) to `src/warm-request.ts`, both in the `shared` layer; every consumer (web/auth, the service worker, app.ts) imports them there, with no re-export left behind.
**Consequence:** no `known` lines remain and `coupling.backend.layer_violations` is bound at 0: a new metrics→web import fails ci-quick.

## 2026-10-16 — devkit c9ef303 and the scorecard ratchet

**Why:** the scorecard grades closet per track, but nothing stopped a PR from lowering a track's pass share.
**Decision:** `docs/metrics/scorecard.json` is committed from `scorecard.py . --mode rebaseline`; `make ci-metrics` (metrics_collect.sh) then runs `--mode check` after the metric bounds and fails a PR whose ratcheted track (T1-T6, T10, T12, T14) drops. Baseline: closet D.
**Consequence:** letters only rise from here; a PR that raises a share runs `--mode tighten` and commits the file. The `metrics-rebaseline` label is the escape hatch, as for the metric bounds. Also moved the 2026-10-16 layer-debt entry to the end, where docs-check's newest-last rule wants it.

## 2026-10-17 — Guard kit and the ESLint base adopted (devkit 164aeb5)

**Why:** devkit now judges code-structure rules from one conf (`guard_check.py`) and ships a shared ESLint base; closet is the TS canary the other repos copy.
**Decision:** `scripts/ci/guards.conf` declares five rules no lint rule held: the outbound-fetch door (sockets, DNS, `node:http` and global `fetch` only in `outbound-fetch.ts`; `errors.tsx` reads STATUS_CODES), no `Math.random`, no `loadConfig` in src/web. `make guard-check` runs in ci-quick; ratchet key `guards.backend.known` (bound 0). No test was deleted: `photo-ref-guard.spec.ts` stays (type-only imports are erased and its other three checks scan SQL text). ESLint spreads `devkit/lint/eslint.base.mjs` first; closet's src-only `no-console` became a scripts/test exemption.
**Consequence:** `scripts/preCommit.sh` (a second gate) is gone; the docs name the real merge (`gh pr merge --squash --match-head-commit`), not a script that never existed. `migration_check.py` is not wired: it reads `drizzle/meta/_journal.json`, which every new migration appends to, as a shipped edit. `coverage.backend.branches` drops 92.37 → 92.36 under `metrics-rebaseline`: origin/main measures 92.36 on 2026-10-17 with no src change, so a branch depends on the day.

## 2026-10-17 — pre-commit split: typecheck and unit run at pre-push

**Why:** the scorecard's T8 read pre-commit p90 33 s (budget 30 s): the hook ran all of ci-quick, and a fresh worktree's first eslint is cold, with prettier run twice (format:check, and again as an eslint rule).
**Decision:** as rollcall #56: pre-commit = ci-guards + `secrets_check.sh --staged` + ci-lint; pre-push = ci-typecheck + ci-unit. ci-quick is the union of the Makefile parts, so the gate and ci.yml are unchanged. eslint-plugin-prettier is dropped for eslint-config-prettier: formatting is format:check's alone.
**Consequence:** a type error is caught at push, not commit. A new ci-quick part goes into a hook step too (scripts/ci/hooks.conf).

## 2026-10-17 — The outfit destination has one owner: query, body, hidden fields and label

**Why:** `src/web/outfits/destination.ts` documented itself as the one parser and writer of `?for=`, yet the `for`/`occasion`/`replace` query schema was spelled in five routes, the hidden fields that post it back in the gallery and Styling, the pick label ("Plan for Tuesday", "Add to the trip") in both pages, and the posted body's pattern in `schemas.ts` beside the module's own format constants. jscpd counted four of the 33 clone blocks here; the refactor skill's drift lens (two writers of one policy, a documented owner bypassed) picked it over the larger capsules/trips form group, whose copies are design (two products, no owner yet).
**Decision:** the module (now `destination.tsx`) owns `DestinationQuery` (lenient strings, spread into a page's querystring), `DestinationBody` (strict, a write's) and `DestinationFields` (the hidden fields); `destination-views.tsx` (was `day-destination.tsx`) owns what the pages say of one, `DayDestinationLine` and `destinationPickLabel`, because the label needs `t` and `coupling.backend.fan_in_max` is i18n's importer count (122): the parser module importing it would have raised that bound. Every feature spreads or renders them. `destination.spec.tsx` proves the round trip: what `DestinationFields` writes, `DestinationBody` accepts and `parseDestination` reads back. No guards.conf rule: the guard grammar has no "only this file spells this attribute" kind; the ratchet's `duplication.repo.clones` 33 → 30 and `jscpd_percent` 0.43 → 0.38 hold the consolidation.
**Consequence:** a feature spelling the `day:`/`trip:` format, a `for: Type.Optional(Type.String())` of its own, or a label switch on the kind is a regression (calendar and outfits AGENTS.md). One form keeps writing the field names by hand: the plan sheet's GET into Ideas, whose occasion is the user's radio choice, so a posted-back destination component cannot carry it; its `for` value is `destinationTarget`'s (Codex review of #408). Old builder links (`/outfits/new?for=…`) now also carry `replace` through to Styling, as every other reader did. Remaining clone groups for the next lane: capsules/trips forms (6 blocks, design until a shared field component exists), gallery/styling query shape beyond the destination (`capsule`, `with`), the four photo route preludes, the two cron timers.

## 2026-10-17 — Complexity sweep, error text through errorFields, migration guard wired (devkit 174d401)

**Why:** the ratchet holds two functions over cognitive 15. devkit #86 and #91 made three closet gaps expressible: names from `node:http`, the drizzle journal append, and logger calls that splice error text. The new rule found ten such calls (a fetch or driver error can quote a URL with its token). Pino's default serializer also wrote every `{ err }` raw, with all of the error's own fields.
**Decision:** `decideSuggestion` hands its bought and dismiss-group arms to functions, as undo-group already did, and `decideOnPick` does the same with dismiss-pick, with `settledBy` naming the "reopens its need" test. `crossFieldProblems` hands over the order-mail group. `errorFields` (src/logger.ts) is every logger's `err` serializer: it redacts the error tracker's credential shapes (now `src/secret-text.ts`, one list for both; a Drizzle `params:` tail included, Codex review), URLs (not file:// frames) and `key=value` pairs, keeps type, code, status, causes and the stack, and drops other fields. Unlike rollcall's helper it keeps the stack, because errors.spec holds "a 500 logged with its stack". `@outbound-http-sockets` bans the socket names; `migration-check` runs in ci-guards (the pre-commit hook and ci-quick).
**Consequence:** log lines change: those ten messages lose the error text, which is now under `err`, and every `err` is redacted. The names ban is a deny-list: `import * as http` in errors.tsx would pass it. `readInbox` (cyclomatic 14, a flat list of optional reads for one statement) is why cyclomatic_max stays 14.
**Decision:** `decideSuggestion` hands its bought and dismiss-group arms to functions, as undo-group already did, and `decideOnPick` does the same with dismiss-pick, with `settledBy` naming the "reopens its need" test. `crossFieldProblems` hands over the order-mail group. `errorFields` (src/logger.ts) is every logger's `err` serializer: it redacts URLs (not file:// frames) and `key=value` pairs, keeps type, code, status, causes and the stack, and drops other fields. Unlike rollcall's helper it keeps the stack, because errors.spec holds "a 500 logged with its stack". `@outbound-http-sockets` bans the socket names; `migration-check` runs in ci-quick.
**Consequence:** log lines change: those ten messages, and five the rule cannot see (a describe helper, a `why` string, a child process's reply, a connection reason, `String(error.cause)`; Codex on #406), lose the error text, which is now under `err`, and every `err` is redacted. A push failure logs its HTTP status, not the push service's body. The names ban is a deny-list: `import * as http` in errors.tsx would pass it. `readInbox` (cyclomatic 14, a flat list of optional reads for one statement) is why cyclomatic_max stays 14.

## 2026-10-17 — Runner images pinned to ubuntu-24.04 (devkit 174d401)

**Why:** `ubuntu-latest` moves to a new OS on GitHub's schedule, so a green workflow can turn red with no commit here; devkit #105 makes workflows-check fail on it.
**Decision:** every job in ci.yml and nightly.yml runs on `ubuntu-24.04`.
**Consequence:** a newer image is a deliberate PR that changes the pin and watches ci.yml and the nightly run once.
**Rebaseline:** devkit #108 drops Markdown, text and lockfiles from jscpd's denominator, so `duplication.repo.jscpd_percent` reads 0.39 on main's own tree (0.38 before) with the same 30 clones; that one bound moves (label `metrics-rebaseline`). `make metrics-rebaseline` is now a target, as the ratchet's failure message assumed; it would also have dropped the report-only `fan_in_max`, which stays.

## 2026-10-17 — One owner per transaction (devkit bca8cbd: own-transaction, report-only.json)

**Why:** the scorecard read `arch.own_commit` UNMEASURED: drizzle has no session object for devkit's Python tracer, and closet spells a transaction `db.`, `this.db.` and raw `BEGIN` in `client.query`.
**Decision:** guards.conf `@own-tx` (devkit #113) lets only the query/write modules it lists and `src/db/migrate.ts:recordBaseline` open, commit or roll back a transaction; 0 violations on main, and a planted `db.transaction(` in `src/web/wardrobe/urls.ts` fails it. `docs/metrics/report-only.json` (devkit #112, written by `make metrics-tighten`) carries `vuln.*` and `fan_in_max` to the scorecard.
**Consequence:** a new transaction site joins an owner module or the line, in the same PR. T4 0.6 → 0.8.

## 2026-10-17 — devkit c2d7e22: image for every app path, sonarjs rules, rebaseline KEYS

**Why:** devkit #115 refuses `GATE_AREAS_IMAGE`; closet's `""` had let #404, #406, #408 and #409 merge src/ changes no image build or smoke booted. devkit #110 exports sonarjs rule maps, and #116 makes a rebaseline name its keys.
**Decision:** the override is gone and `GATE_IMAGE_PATHS` with it (every path it named is already an app path). `GATE_IMAGE_EXCLUDE_PATHS` lists the app paths no Dockerfile stage COPYs (there is no .dockerignore). eslint registers sonarjs for every linted file with `sonarjsRules`, and specs get `sonarjsTestRules`. The 75 findings (40 nested ternaries, 35 duplicate strings) became named helpers, lookup maps and one-owner consts; outcome tags such as `NOT_ALLOWED` are `as const` values the union types derive from. `make metrics-rebaseline` documents `KEYS=`.
**Consequence:** a new nested ternary or a literal repeated three times fails ci-lint. A new Dockerfile COPY of an excluded path must drop it from the exclude list. Splitting the ternaries put two untested branches on lines of their own, so `weather/views.spec.ts` now pins the push's weather text.

## 2026-10-17 — One owner for a form field's invalid state

**Why:** jscpd's form-field group (pass 2 of the clone ratchet) was drift, not design. Eight copies of label + input + messages decided "this field was refused" in three shapes: capsules and trips never announced their messages (no `role="alert"`), and the garment form, repair log, "Bought it" and fabric weight were red without `aria-invalid`. Only link import also tied the input to its message (`aria-describedby`).
**Decision:** `src/web/form-field.tsx` owns it: `FormField` (label, control, `FieldMessages`) and `inputAttributes` (id, classes, `aria-invalid`, `aria-describedby`); `Messages` and `inputClass` left `layout/parts.tsx`. guards.conf `@field-invalid` holds `input-error` and `aria-invalid` to it and to `auth/form.tsx`, whose inline-check slots are a separate design.
**Consequence:** a refused input is now invalid, described and announced on every post form (the colour dropdown's messages are announced only). That is an accessibility-tree change, not a visual one. The capsule/trip create-edit page frame is still two copies; their offline-guard difference is #411. `coverage.backend.branches` was rebaselined 92.49 to 92.48 (label metrics-rebaseline): about 35 covered duplicate branches were deleted and 14 covered ones added, a denominator effect, not lost coverage.

## 2026-10-17 — One owner for the checklist protocol

**Why:** jscpd's pass-2 groups held three hand-written checklist bodies (two in capsules, one in trips) and four hidden `shown` inputs. Trips imported `unchecked` from capsules' validation, a cross-feature reach. The two trip writers resolve an id sent as both packed and unpacked differently (`setPacked` packs it, `setItemsPacked` unpacks it); no post reaches that, since `unchecked` never returns a checked id.
**Decision:** `src/web/checklist.tsx` owns `checklistBody(field, maxItems)`, `unchecked` and `ShownId`. Posted names (`ids`, `capsuleIds`, `packed`) and caps (2000, 500) stay per list, because cached pages post them. guards.conf `@checklist-shown` keeps `name="shown"` there.
**Consequence:** the schemas and rendered markup are unchanged. A new checklist starts from the owner; a hand-made `shown` input fails ci-quick.

## 2026-10-18 — One owner each for the place picker and the timer loop (clones 25 to 22)

**Why:** pass 3 of the clone ratchet. The home city and a trip's destination each owned the place search: the field's 2–100 bounds, the query schema, the try/catch answer, the result list, the posted coordinates and the body schema (trips' said "the weather's own shape", a copy held by a comment). `scheduleNightly` and `scheduleMinutely` each carried the timer loop, the cron job per run and the bounded stop.
**Decision:** `src/web/weather/place-picker.tsx` owns the picker (each picker brings only its `Form`); `scheduleJob` (`src/maintenance/scheduled.ts`) owns the loop, the two schedulers bringing only `untilNext`. guards.conf `@place-fields` and `@cron-loop` hold each to its owner. devkit synced to c411302 (jscpd_percent report-only); its devkit-check reads gate_plan.sh from disk unless `--staged`, so the pre-commit hook's guards step is now `ci-guards-staged` (Codex review).
**Consequence:** rendered markup is byte-identical (old and new components rendered side by side). A trip's picked name is now capped by the picker's 200, equal to `TRIP_DESTINATION_MAX`. Left as design: the capsule/trip create-edit frame (#411 rides on it), plan/trip add page tails, the capsule/inbox `resolve` prologue, the parts.tsx icon wrappers, schema and query twins. Link tabs and the sheet backdrop follow in their own PR. `make metrics-tighten` now drops the report-only bounds (`jscpd_percent`, and `fan_in_max`, 123 with the picker's i18n import) from ratchet.json; both stay in report-only.json.

## 2026-10-18 — One writer each for link tabs and the sheet backdrop (clones 22 to 19)

**Why:** the clone ratchet's pass 3, second half. The Wardrobe, Outfits and Calendar tab bars each wrote a link tab's role, `tab-active` and `aria-selected` by hand, and nine dialogs wrote their tap-outside close (`modal-backdrop`).
**Decision:** `LinkTabs` (`src/web/layout/link-tabs.tsx`; a `false` entry is a tab left out) and `SheetBackdrop` (`layout/parts.tsx`) own them. The backdrop's label stays each sheet's: Cancel on the plan sheet and Styling's save, which ask a choice, Close elsewhere. guards.conf `@link-tabs` and `@sheet-backdrop` fail a hand-written copy.
**Consequence:** the tab bars render byte-identical markup (old and new rendered side by side). The selfie viewer's backdrop button loses a redundant `type="submit"`, the default for a button in a form. `coverage.backend.branches` was rebaselined 92.48 to 92.47 (label metrics-rebaseline): the three tab bars' twelve covered branches became `LinkTabs`' six, all covered, a denominator effect; the gate read 92.47 twice where a local run reads 92.48.

## 2026-10-18 — devkit 7ed3645: `make merge` is the merge path; gains lock in; scorecard v2

- **Why:** no paid GitHub features (owner, 2026-10-18), so the merge itself must check the gate; and a ratchet that tolerated BETTER let gains slip back.
- **Decision:** `make merge PR=<n>` (devkit/bin/pr_merge.sh) is the only merge: `local-gate` and `codex-review` (`GATE_MERGE_REQUIRES`) success on the exact head, `main` unmoved since the gate. `ci-metrics` fails on BETTER until `make metrics-tighten`; size, jscpd percent and fan-in are report-only (docs/metrics/report-only.json). `ci-smoke` runs under the tier guard (120 s) and `ci-image` under `docker_bounded.sh`.
- **Consequence:** `docs/metrics/scorecard.json` holds only the WIRED share (19/19 repo-scoped). The machine-scoped gh shim is not installed here yet, and BITE's unguarded count is the pre-local-gate merges up to #376, ageing out of the 30-day window.
- **Gotcha:** `metrics-tighten` locks in any gain, even inside the ratchet's 0.05 float tolerance; branch coverage moves 0.01 run to run (v8 merging of `wardrobe/destination.ts`), so a 92.48 tighten failed the next gate as WORSE. Leave sub-tolerance coverage gains at main's bound.

## 2026-10-19 — An add or edit page is one frame, disabled offline (#411; clones 19 to 16)

**Why:** `PostForm`'s offline guard (`needsNetwork`) was each page's opt-in, and only the trip form had opted in. A cached capsule, garment or "Bought it" form opened offline posted into the worker's offline page and lost what was typed, and the capsule's Delete stayed live. That breaks AGENTS.md's "unreachable writes are disabled with a reason, never dropped". The capsule/trip create-edit frame was also the clone triage's last drift group (#412, #414).
**Decision:** `FormPage` (`src/web/layout/form-page.tsx`) owns the frame: the `formPage` app bar, `PageMain`, one always-guarded `PostForm`, Cancel then the submit, and a guarded Delete. The four forms bring only their fields. `@form-page` (guards.conf) keeps `<CancelLink` there; `expectOfflineGuarded` tests each form. connectivity.js logs how many write controls it disabled. Not chosen: `needsNetwork` on by default in `PostForm`, the issue's owner call, since 14 other PostForms (login, tokens, link import) would change too.
**Consequence:** the four forms are disabled offline with the banner's reason. Visible: trips and capsules put Cancel before Save, both full width, as the garment form did; the capsule, trip and "Bought it" columns are `narrow` (40rem, was 32rem; phones unchanged). The repair log's note and day now carry the required mark (the issue's side note). jscpd's share fell 0.23% to 0.19%.

## 2026-10-19 — devkit 367dc33: recipes on the Node pin, changed-file expression complexity

- **Why:** devkit-check warned that a hand-run make used PATH's Node, not `.nvmrc`'s (devkit #166); `sonarjs/expression-complexity` has 2 findings on main, so it cannot join the whole-tree rules yet (#161).
- **Decision:** `SHELL := devkit/bin/toolchain_shell.sh`; ci-lint runs `changed_lint.py eslint` over src, test and scripts, the files lint:check reads. A planted six-term `&&` in a changed file fails it; five terms pass. A hand run's ci and smoke container names carry the worktree (`throwaway_pg.sh name`, #162); devkit-check missed the old literals because they sat in `?=` variables. renovate.json already extends the preset with no automerge.
- **Consequence:** a new chain of five or more operators fails the PR that writes it; the 2 existing drain as their files are touched, then the rule moves into eslint.config.mjs. Metrics 100 SAME, 0 tightened; scorecard wired 24/24.

## 2026-10-21 — devkit 401c9b7: metrics merge per key, vitest timeouts stretch with load

- **Why:** two PRs that each move a metrics bound conflicted on docs/metrics/\*.json (#176), and fixed 30 s vitest timeouts failed gates on a loaded box (#175).
- **Decision:** `.gitattributes` routes docs/metrics/\*.json through devkit's per-key merge driver (#176; `make install` sets it per clone); vitest.config.ts wraps its 30 s timeouts in `loadScaled` (devkit/lint/vitest.base.mjs, #175), so a gate on a box above its core count stretches them by `DEVKIT_LOAD_SCALE` (cap ×2).
- **Consequence:** `coverage.backend.branches` rebaselined 92.47 to 92.46 (label metrics-rebaseline): an untouched origin/main tree reads 8642/9346 = 92.46 today, file for file the same as this branch. The bound has drifted 92.48, 92.47, 92.46 over three days with no source change, which points at a date-dependent branch in a spec; open, not chased here.

## 2026-10-21 — `make merge` requires Codex's review of the head (GATE_CODEX_REVIEW=1)

**Why:** `GATE_MERGE_REQUIRES=codex-review` wants only a success status, whatever commit its text names, so a head Codex never reviewed (failed, missing, or reviewed an older commit) merged on any codex-review success. devkit #189 made the stricter check opt-in; the fleet opts in.
**Decision:** only `make merge` reads it. A failed, missing or stale Codex review of the head blocks unless the head's codex-review success names the fallback review of that exact commit (`… (Codex at limit) of <sha7>` or `<sha8> passed on Claude self-review`). #417 to #420 already recorded that form.
**Consequence:** every push needs a fresh Codex review (or a fallback naming that push's head) before `make merge`; a codex-review success left from an earlier head no longer carries.

## 2026-10-22 — Vitest tiers rerun with the clock shifted; coverage no longer moves with the date (devkit 31d9f2a)

**Why:** devkit #212 added the vitest half of the clock shift. Closet's db tier failed 6 specs at +30d/+365d, and its covered branches read 8643, 8644, 8642 of 9346 at 0, +30d, +365d: the drift the 2026-10-21 entry left open.
**Decision:** `GATE_JOBS_CLOCK` names `ci-unit` and `ci-db` (scripts/ci/gate_plan.sh); vitest.config.ts lists devkit's clock-shift setup files (since 2026-10-26 its `clockShift()` plugin). Root fixes: `pending_photo` rows take `created_at` from the app's clock, the clock reconciliation's cutoffs already use (3 specs); photo-storage.spec.ts dates its live file from the clock `prepare()` reads (1). The 2 muse-round-close specs stay in clock_shift.conf: the Muse writes and their quiet window are Postgres `now()` across decisions, feedback and rounds by design (shared instants, the feedback margin), not a small binding. The drift's sources: trips.spec.ts, the gallery's weather block and mcp-statements.spec.ts pin `Date` to `STUB_WEATHER_NOW` (the stub's weather and the seed's history are the date's); a `roundWhat` spec and a deterministic stale-need 409 (the two-phone race reached it only some runs, muse-inbox.spec.ts) cover branches only a shift or the scheduler reached.
**Consequence:** 8645/9346 covered at 0 (twice), +30d and +365d. The three pinned blocks no longer see the shift (a pin is what it checks for); a new weather or seed spec pins too. The CLOCK group runs on every "other" path, so a .github- or Playwright-only PR pays two more unit and db runs per offset.

## 2026-10-22 — Every PostForm is disabled offline unless it says why (#411)

**Why:** owner, 2026-10-22: "the offline guard is ON BY DEFAULT for every PostForm." #417 guarded the four `FormPage` forms; 15 others still posted from a cached copy into the worker's offline page. 14 are now guarded: sign in, register, email, password, account deletion, two token forms, link import, laundry, sharing, the add sheet's two photo forms, cutout retry, bulk select.
**Decision:** `PostForm` always renders `data-needs-network`; `allowOffline="<reason>"` (rendered `data-allow-offline`) is the only opt-out, and guards.conf `@post-form-offline` refuses one without a 12+ character literal. connectivity.js guards a form's `elements`, so a `form=` control outside it needs no marker: "Add a copy" lost its own, as did laundry's Mark washed inside its form. One opt-out: the styling form, since a guarded form is dimmed whole and its strips must stay usable offline ("choosing still works"); its Save, Shuffle, picks and + Add row carry their own markers (Add row's is new: it sent the rows' inputs, which a guard would have dropped). `expectFullPage` fails any unguarded PostForm on every page; `test/offline-writes.spec.ts` checks the browser.
**Consequence:** visible: those forms' controls, submit included, are disabled and dimmed while offline. htmx writes outside PostForm that carry no typed input (garment and outfit menu actions, a calendar entry's ×, the invite link, the push test, the inbox's seen mark) stay unguarded; every one holding input already was.

## 2026-10-23 — Scorecard bounds record each check, not a share

**Why:** devkit #218 made the scorecard ratchet hold each check by name; the share-only `{"wired": 1.0}` file bounds no check and fails `scorecard_file` until rewritten.
**Decision:** `scorecard.py . --mode tighten` (the scorecard step of `make metrics-tighten`) rewrote `docs/metrics/scorecard.json` as `{"checks": {<id>: wired}}`; every check the share counted stays wired. Unwired, recorded as backlog: none.
**Consequence:** ci-metrics now fails a recorded wired check that goes unwired, and a backlog check once wired until `make metrics-tighten` records it.

## 2026-10-26 — vitest.config.ts takes the clock shift from devkit's `clockShift()` plugin

**Why:** devkit #227 replaced its setup-files export with the `clockShift()` vite plugin (setup file first in every project's setupFiles, the file allowed past `server.fs.strict`, a no-op unshifted); #228 deprecated the export with a 30-day removal window and devkit-check warns on it.
**Decision:** `plugins: [clockShift()]` on the root config; the root `setupFiles` line that only carried the shift is gone. Vitest stays on 4.0.18 here (fleet target 5, a separate change).
**Consequence:** same runs as before at 0, +30d and +365d: unit 1519, db 4513, the two muse-round-close entries the only clock_shift.conf exceptions.

## 2026-10-26 — The page audit paces the app's rate limits; WebKit's double 401 (#374, #301)

**Why:** the nightly's audit failed `suggest_garment` with a 429: it and `add_garment_from_link` spend one `MCP_LINK_IMPORT_LIMIT` (10 a minute per user), and each had capped its own `runs` to fit alone (18 calls). Per-step caps do not compose once steps share a counter, and the photo choice's limit answers 200, so an over-budget run there would time a refusal unnoticed. The same run expected `/healthz`'s old 204 (an alias of `/health/ready` since #384), and WebKit logged the refused login's 401 twice (the worker's fetch and the document's).
**Decision:** a step declares `limits` (`AuditLimit`, `scripts/audit/budget.ts`: `auditLimit()` over the constant in `rate-limit.ts`, whose windows are now the number 60 000 the plugin parsed '1 minute' to, typed by `satisfies`); one `Budgets` tracker per walk waits before every run until each budget has room (sliding window, so the plugin's fixed one never trips) and logs the wait. `runs` stays a sample count. `/health/live` and `/health/ready` joined #174. `test/auth.spec.ts` asserts every console error is the 401 line, at least once, and awaits the registration's inline check before submitting (a Mac's WebKit logged the cut-off request as `htmx:sendError` 7 runs in 8).
**Consequence:** the walk is slower by about a minute (the MCP link budget). A new limited step that forgets `limits` still 429s, as before; the rule is in `test/AGENTS.md` and `docs/perf/README.md`.

## 2026-10-26 — Tests on vitest 5.0.3 and vite 8.3.4 (fleet target); config is vitest.config.mts

**Why:** fleet target (orbit #127, rollcall #91). Vitest 5 makes `vite` a required peer; vite 8's optional `esbuild` peer (`^0.27 || ^0.28`) refused our direct `esbuild ^0.25` (ERESOLVE), and vite 8 warns that `vitest.config.ts` is ESM in a CommonJS package (vite 7 did not).
**Decision:** exact pins vitest, @vitest/coverage-v8 5.0.3 and vite 8.3.4; `esbuild` `^0.28.2` (vite 7 already ran 0.28 nested; fonts.css, src-sw.js and bundle.css build byte-identical); `@types/node` stays `^22` (peer `^22 || >=24`, .nvmrc 22); no DOM environment to pin. The config is `.mts`, which clears the loader warning without `"type": "module"`. Migration guide checked: no nested `vi.mock`/`vi.hoisted`, no `sequential`, no worker-id use, no unawaited `resolves`/`rejects`; the projects already say `extends: true`, and the clockShift() plugin handles v5's appended setupFiles.
**Consequence:** unit 1519 and db 4513 at 0/+30d/+365d, the same two clock_shift.conf exceptions. Vite 8 transforms with Oxc, whose source maps split single-line `if (…) throw` statements and `??` sort tie-breaks that esbuild's maps folded into covered code: 5 statements and 4 branches, always unexecuted, became visible, so `coverage.backend.lines` 97.46 → 97.45 (metrics-rebaseline; branches 92.46 held). Those paths are the coverage to add next, not a regression.

## 2026-10-26 — Tailwind scans src/ and public/js/ only

**Why:** `@import "tailwindcss"` with no `source()` let Tailwind v4 scan every tracked file, devkit/ and docs/ included, so prose words became classes (devkit-check's warning; rollcall #81's `.shadow`).
**Decision:** `@import "tailwindcss" source("../../src")` plus `@source "../../public/js"`: the views and class helpers, and the client modules' classList/className. No other tracked file names a class at runtime.
**Consequence:** the built bundle.css loses 44 of 734 class selectors and gains none (155.4 → 143.9 kB); each lost one occurs only in docs/, devkit/, CHANGELOG, eslint.config.mjs, test/ or comments (incl. daisyUI's drawer, navbar, validator and react-day-picker blocks). A class used only from a new directory needs an `@source` line here.

## 2026-10-26 — Production advisories cleared: MCP SDK 1.32.2, zod 4, fastify 5.12.7; the MCP element cap

**Why:** OSV reported 4 high and 13 other advisories in locked production packages that landed with no code change (vuln.backend 0/4/17). The MCP SDK's GHSA-46jr-4wx8-v453 fix is an `McpServer` option that is off unless set; zod 3.25 has no fixed 3.x (GHSA-mrhx-c7xc-m3w5 needs 4.6.6).
**Decision:** direct bumps `@modelcontextprotocol/sdk` ^1.32.2, `zod` ^4.6.7 (imports now `'zod'`; the code already used the `zod/v4` API), `hono` ^4.13.14, `fastify` 5.12.7 (still exact); `npm update` for transitive body-parser 1.20.9/2.4.0, qs 6.16.1 (via express 4.22.3), fast-uri, fast-copy. No overrides needed. `/mcp` sets `maxToolInputElements` to `MAX_TOOL_INPUT_ELEMENTS` (10 000, about 5x the largest real call); coverage targets' colours and materials gained the `.max()` every other array input has.
**Consequence:** vuln.backend 0/0/0. The token check runs before the SDK, so both MCP DoS paths were owner-only. Zod 4.5+ visible changes: `z.iso.datetime()` needs seconds (`feedbackUntil` is our own ISO string), string bounds count code points, and tools/list's JSON Schema now carries `.int().min().max()` bounds it used to drop. body-parser is reachable only through express, which closet never mounts.

## 2026-10-26 — A probe asked for mid-flight probes again; offline-writes blocks the worker

**Why:** `offline-writes.spec.ts` failed 9–17 runs in 100 in WebKit (#436), for two reasons. `probe()` handed a call made mid-flight the running probe's promise, so an `offline` event during the page-load heartbeat took its 200 and the app stayed online for 30 s (on a phone too, after a failed request). And once the worker controls the page, WebKit sends `/health/live` through it, past `page.route`.
**Decision:** `probe` is `singleFlight(task)` (`public/js/single-flight.js`): still one probe at a time, but a call while one runs gets one more run after it, shared by every call in that window. The spec runs with `serviceWorkers: 'block'`: it tests `connectivity.js`, which never depends on a worker.
**Consequence:** an outage seen mid-probe costs one extra HEAD, never the 30 s heartbeat. Locally, both fixes together: 0 in 100 runs under 10 workers, twice; either alone still failed. A spec faking the heartbeat with `page.route` blocks the worker (`docs/testing-webkit.md`).

## 2026-10-27 — jscpd from devkit's pin; `make pr` opens PRs on origin

**Why:** devkit #235 gave jscpd one pin (5.4.2, run through `bin/npm_tool.sh`) and deprecates a repo's own `node_modules/.bin/jscpd` until 2026-11-25; closet's devDependency 5.4.0 was that legacy path. devkit #255 added `pr_create.sh` and devkit-check warns while a gate target has no `pr` target.
**Decision:** jscpd leaves package.json and the lock; metrics.conf's `dup` line already had no `--bin`. `pr: ; devkit/bin/pr_create.sh` sits beside `merge`, and docs/workflow.md steps 3 and 6 name `make pr` and `CODEX_FALLBACK=1 make merge`.
**Consequence:** `duplication.repo.clones` 16 and `jscpd_percent` 0.19 on both pins; devkit-check prints ok with no warning.

## 2026-10-27 — One wardrobe guard per plugin reads `?ownerId=` itself

**Why:** jscpd's clones held three hand-written `authorizeWardrobe` wrappers (garment-access, capsules, the wishlist inbox) that differed only in their 404 message, and 40 routes relayed `request.query.ownerId` into them by hand (three helpers took it as a parameter only to pass it on).
**Decision:** `wardrobeGuard(db, notFound)` (`sharing/access.ts`) returns `authorize(request, need)`, which reads the request's `?ownerId=` (`WardrobeRequest`); each plugin binds it once (`garmentGuard(db)` for the garment routes, the capsule, inbox, export and Styling plugins with their own message). `authorizeWardrobe` stays for a caller whose wardrobe is not the query's (the MCP tools' user id). The inbox page and its next page read through one `addressedInbox`.
**Consequence:** behaviour is unchanged (the authorization matrix specs pass as they were); `duplication.repo.clones` 16 → 12. A new share-aware route calls its plugin's `authorize`, never a wrapper of its own.

## 2026-10-27 — Shared view pieces: the Saved picker, ChipGroup, the entry-page preview, the outline icon frame

**Why:** jscpd's clones held four copies of one view concept each: the plan page's and a trip's add page's Saved section, two `ChipGroup`s (the garment form, the style profile; one had gained a hint), login's and register's link preview (og tags plus the schema.org WebPage, always together), and parts.tsx's Heroicons outline frame.
**Decision:** `SavedOutfitPicker` (`outfits/saved-outfit-button.tsx`; the page passes its heading, action, hidden fields and each outfit's note), `ChipGroup` in `form-field.tsx` beside `FormField`, `AccountShell`'s `description` (it writes both previews), and `OutlineIcon` in `layout/parts.tsx` (Camera and Photo library; HangerIcon keeps its own frame, which is not `aria-hidden`). Markup is unchanged.
**Consequence:** `duplication.repo.clones` 12 → 8. The other 20 inline SVGs keep their own frames: they vary in stroke, box and labelling, so no one frame owns them.

## 2026-10-27 — Data seams: coordinate columns, newOutfitSlots, wornPairs, updateOwnedGarment

**Why:** jscpd's clones held four data rules written twice: the numeric(4,2)/(5,2) of a stored coordinate (ten columns over four tables, scale 2 only by agreement with `COORDINATE_DECIMALS`), MCP create_outfit's and suggest_outfit's read-judge-slot sequence, insights' and the recap's pair naming, and three garment writers' owner-scoped update.
**Decision:** `latitudeColumn`/`longitudeColumn` in `schema.ts` derive precision and scale from `COORDINATE_DECIMALS` (drizzle-kit generate: no schema changes); `newOutfitSlots` in `outfits/gone-garments.ts` (one read, the #219 refusal, the slots); `wornPairs` in `wardrobe/insights.ts`; a private `updateOwnedGarment` under `updateGarmentFields`, `updateGarmentProperties` and `setCondition`, which keep their typed field sets.
**Consequence:** behaviour unchanged; `duplication.repo.clones` 8 → 4. Left as coincidental: `push_reminder`/`week_replan` (two claim tables of different owners), the calendar's two upserts (different conflict rules and answers, one statement each), the trip's two packing posts (different writers and answers), and `get_garment`/`get_garment_photo`'s one-line preamble.

## 2026-10-28 — Images ship from the publisher host; ci.yml's publish job deleted (devkit #273)

**Why:** the owner chose one fleet publisher on the publisher host, closet and redlib included although their public Actions still work (local-publish-design.md Q1, 2026-10-27); devkit #273 built it. ci.yml's `publish` job was a second mover of `latest`, with no registry prune (GHCR held 100+ closet versions).
**Decision:** devkit 2720daa; `PUBLISH_IMAGE=ghcr.io/agandhi4/closet` and `publish:` (homelab `devkit-publish@closet.timer`). `ci-image` was already build-only and the gate's `image` job already runs `ci-smoke`, so the publisher runs the gate's two targets. ci.yml keeps only its `workflow_dispatch` test jobs (a public repo's Actions still run; no quick-check existed); nightly.yml now writes its own gha layer cache, which the publish job used to.
**Consequence:** a merge that changes an image input reaches `latest` within 5 min plus the build and the deploy at the next `*:40`; a merge the gate's image job would skip (docs, `GATE_IMAGE_EXCLUDE_PATHS`) publishes nothing. Each publish prunes GHCR to the 10 newest `sha-*` images, so the first one deletes the backlog. Branch protection is unchanged (`local-gate`, `codex-review` are statuses, not workflow jobs).

## 2026-11-02 — Docs describe review rounds and the main check, not the retired gate

**Why:** devkit retired the pre-merge gate (2026-11-02), but AGENTS.md, docs/workflow.md,
docs/operations.md and the Makefile still described `make gate` and `local-gate`, and the `gate`
target called the deleted `devkit/bin/local_gate.sh`, so `make gate` failed.
**Decision:** a PR merges on review rounds (`@codex review` or `make review`, cap 3); main is
proven at deploy by check_tree on the publisher host (≤ once per 3 h, red files `main-red`). `make gate`
runs devkit's stub; `GATE_STATE_NAME` is gone (unread).
**Consequence:** a merge-order clash (duplicate migration numbers) now shows on main and is fixed forward.

## 2026-11-09 — .claude/settings.json denies the five tools no lane can use

Why: claude-kit measured (2026-11-09) that a session's first API call is re-read on every later call, and that the Artifact, ArtifactComments and ArtifactData schemas cost 11.4k tokens, SendFeedback 2.0k and AskUserQuestion 1.7k of it; a whole-tool `permissions.deny` drops the schema from every session and lane in the repo.
Decision: the deny list follows claude-kit's `templates/project-settings.json` (claude-kit #67). No plugin skill or agent uses these tools, and an unattended lane cannot answer a question or publish a page.
Consequence: interactive sessions here lose the artifact publish flow and the question prompt; removing a line from this file brings one back (deny beats allow, so `settings.local.json` cannot).

## 2026-11-11 — CHANGELOG and the upstream Copilot files retired

**Why:** `CHANGELOG.md` had not moved since 2026-09-26 and claimed semver, which the 2026-10-13 release identity retired; `.github/agents/TDD.agent.md` and `.github/prompts/boilerplate.prompt.md` (upstream Copilot config) told agents to write to it and to prefer `_hyperscript`, which `expectFullPage` refuses.
**Decision:** all three are deleted (#374). What ships is the squash title on `main` and its `ship-<date>-<sha7>` tag; the rules the prompt held that we keep are in AGENTS.md's Project rules.
**Consequence:** no changelog to keep; a Copilot or VS Code agent no longer reads rules that contradict AGENTS.md. History cited as "CHANGELOG Unreleased" (`docs/PROJECT_LOG.md`, the 2026-09 reports) is in git before this commit.

## 2026-11-12 — The repos moved to the kashhq organisation; the image did not

**Why:** closet, devkit, claude-kit and homelab were transferred from `agandhi4` to `kashhq`; GitHub redirects reads, but devkit-check compares `GATE_SLUG` with the live slug and refused every commit, and `gh api` does not follow a redirect on a write.
**Decision:** every repository reference names `kashhq/...` (the gate slug, Renovate's preset, the claude-kit plugin source, the public `llms.txt` links). `PUBLISH_IMAGE` and the docs keep `ghcr.io/agandhi4/closet`: a container package does not move with its repo, and production's autoupdater pulls that name.
**Consequence:** moving the image to `ghcr.io/kashhq/closet` is its own change, made with homelab's compose in the same step. Dated history (`docs/history.md`, reports) keeps the old name.

## 2026-11-12 — Repo links, slug and image name moved to the renamed account kashhq

**Why:** the account was renamed agandhi4 → kashhq on 2026-11-12; the container namespace does not redirect (pulls of `ghcr.io/agandhi4/*` fail), and git redirects only until the old name is reused (devkit #469).
**Decision:** this is the image step the entry above deferred: `PUBLISH_IMAGE`, the compose snippets and every live link name kashhq. This log, `docs/history.md` and the dated reports keep the old name where they record the past; the vendored `devkit/` follows through devkit-sync.
**Consequence:** the next publish pushes to `ghcr.io/kashhq/closet`; homelab's stacks pull it from there (homelab PR of the same day). Until that PR lands, production holds its running image, since the old name has failed since the rename.

## 2026-11-12 — A cutout's thumb is trimmed to the garment; the stored cutout keeps its frame

**Why:** a garment photographed with room around it sat small in its tile (#373), but the mask editor overlays the stored cutout on the centre-padded original, so trimming the cutout would misalign the restore brush (or need a stored crop rect and a migration).
**Decision:** only the thumb is trimmed (`cutoutThumb`: alpha > 24, 5% margin, under 0.5% of the frame keeps it whole), squared and sized to exactly 400 px; every tile reads the thumb. The nobg stays the untouched master. Existing thumbs move with `npm run maintenance:retrim-thumbs`, through a new `rederive` event (ready/edited keep their status) under a new variant key, because thumbs are served immutable and cached by the app.
**Consequence:** tiles show every garment at one size, losing the hint of relative size framing gave; small garments are enlarged to 400 px. Photos whose cutout the browser made (`none`) cannot take a key and keep their untrimmed thumb.

## 2026-11-12 — update_garment edits the garment's own fields through the form's reader

**Why:** MCP tagging loops (#372) still had to open the app to fix a name, category, colours, size, brand, notes, price or date; and update_garment's own property path (two writes, a second read) duplicated what the garment form's reader already rules.
**Decision:** the tool builds the stored garment's edit form (`storedFormValues`, the caller's audience), overlays the changes (null clears; category never), and saves through `formPost` + `readGarmentForm`, as add_garment_from_link does. It writes only the fields whose stored value changed, in one `updateGarmentFields` (now taking a partial), and answers the read garment with them. The weight is posted in grams, since the form's ounces do not read back exactly. A new category presets nothing; `ignored` names what its role drops.
**Consequence:** one set of rules for the form and the agent; a field left out is never rewritten (the product link survives a name edit). Statements 5 → 4; a repeat writes nothing. `updateGarmentProperties`/`setCondition` keep their page callers.

## 2026-11-12 — Homelab topology lives in the homelab repo

**Why:** the repo is public and forked. `docs/operations.md` named pgvault's LAN address, the NAS volume paths, the Pi-hole and Caddy files, the private URL and the public MCP host's chain; the September reports carried the owner's home paths.
**Decision:** production's topology moved to homelab's `stacks/closet/README.md` (private); `operations.md` keeps what holds for any install, with placeholders. The reports were scrubbed, not deleted: code cites them. `docs_rules.sh` (docs-check) refuses a 192.168/16 address outside a spec, NAS volume and home paths, dynamic-DNS and tailnet suffixes and the owner's domain; `devkit/` is exempt (fixed in devkit, then synced).
**Consequence:** git history still holds all of it (no credentials ever did); a history rewrite stays an owner decision. A production change edits the homelab README.

## 2026-11-12 — Tailnet hostnames are role words

**Why:** after #477 the public tree still named the homelab's tailnet hosts (the publisher, the NAS, the error tracker, the HTTP twin) in docs, comments and spec fixtures.
**Decision:** they are role words ("the production host", "the publisher host", "the error tracker", "the HTTP twin"); a fixture host is `<role>.example` (reserved, never resolves). The real names live in homelab's `stacks/closet/README.md`. `docs_rules.sh`'s topology rule now also refuses them, specs included; the dated history files are exempt from the hostnames since they are not rewritten.
**Consequence:** a bare `<name>.box` is refused only in Markdown or URL/backtick context, since code has `.box` properties. The rule avoids `\b`: macOS git grep lacks it and matched nothing.

## 2026-11-12 — The topology guard is devkit's (`GATE_PUBLIC=1`)

**Why:** devkit #477 added `check_public_topology` to devkit-check for its public consumers; closet's own `docs_rules.sh` rule (#477, #479 here) duplicated it.
**Decision:** `gate_plan.sh` sets `GATE_PUBLIC=1`. The local rule stays (#482) until devkit's docs-check runs the topology guard for `GATE_PUBLIC` plans: a docs-only commit or PR runs docs-check alone, never devkit-check. Its history exemption shrinks to docs/reports/ and docs/audits/, as devkit's. The check scans the dated history too, so the hostnames in decisions.md and PROJECT_LOG.md became role words in place (no entry moved or re-dated). The SSRF specs' private and CGNAT addresses are generic range examples, so each such line ends `// topology example`.
**Consequence:** a new pattern is added in devkit and synced. The local rule is gone as of the devkit b0eb8e2 sync (devkit #486: docs-check runs the guard for `GATE_PUBLIC` plans). devkit's rules are generic shapes (any `.box` host in Markdown included), never a real name: the owner's domain is no longer checked, since a rule spelling it publishes it (devkit #478).

## 2026-11-12 — A rotate is refused only for a mask its turned copy would lose (#248)

**Why:** the rotate's stale check compared the photo's version, which every cutout bumps, so a second ↻ tap while the first photo's cutout was still pending met the cutout landing and got a 409 error page; the photo the user saw had not changed.
**Decision:** `rotateStillValid` (`src/web/wardrobe/writes.ts`), under the same garment and row locks: the same photo row is still required (another rotate or upload refuses), and then only a mask the turned copy lacks refuses it: with a kept mask any new version, without one a mask saved since. A job's result, a retry or a rederive passes; the rotate requeues the turned photo's own cutout.
**Consequence:** the version stays the check for an edited photo (two masks race exactly as before); a new event that brings user-made cutout bytes must be added to this rule, or a rotate could delete them.

## 2026-11-12 — A strip's keyboard focus moves at keydown; its steps are aria-disabled (#469)

**Why:** focus followed a keyboard step only when the observer chose the target (a 1.5 s record, `FOCUS_WINDOW`), so Enter mid-scroll opened the item being left, a held key stayed on it, and the late `focus()` pulled focus from wherever the user had gone. The step buttons were `disabled` by the script: enabled before it ran, and a focused Next dropped focus to `<body>` at the end.
**Decision:** the arrow handler focuses the step's target synchronously (`preventScroll`); nothing moves focus afterwards. Steps and buttons read one `position()` (the in-flight `heading`, else the chosen item); a step to an end or an inert item is unavailable. The buttons render `aria-disabled="true"` and `syncSteps` sets it, never `disabled`; styling.js re-syncs on a lock.
**Consequence:** a disabled step stays focusable (one more tab stop at an end, on fine pointers only) and a held key on it is a no-op. For a moment the focused option is not yet `aria-selected`; Enter on it only centres it. Selection still moves only through the observer.

## 2026-11-12 — Link import tells a shop that blocks us, and reads big pages up to the cap (#347)

**Why:** of Muse's first ten `suggest_garment` calls four failed. Probed from the Mac with the fetcher's headers: Shopify stores behind Cloudflare (darntough after its www→apex 301, which was followed; blauerboardshop) answer product pages 429 `Retry-After: 60` over HTTP/1.1 whatever the User-Agent, and 200 to the same request over HTTP/2; campmor is Cloudflare's 403 challenge (`cf-mitigated: challenge`) to any UA; sunandski's product pages are AWS WAF's 202 challenge (`x-amzn-waf-action: challenge`) and its og/twitter image is the site logo, `image/svg+xml` (the header is honest; product photos are `image/jpeg`). blauerboardshop's product page is 3.8 MB of HTML, its JSON-LD and og tags in the first 110 KB, `</head>` at 3.2 MB behind a size-chart blob.
**Decision:** the outbound fetcher answers a user's URL that gets a 403, a 429 or a challenge header (any status) with `blocked-by-site` (status kept; fetches naming `hosts` keep `http-status`); the link page says so, and the MCP tools' errors lead with the reason. A page past 2 MB is cut at 2 MB (`truncated`), never refused; images and JSON past their caps still are. No magic-byte sniffing: the refused types were honest. No HTTP/2 and no browser User-Agent: that would be getting past a shop's bot rule, an owner decision.
**Consequence:** `too-large` is now only an image's (or JSON's). A truncated page may cut a late JSON-LD block, which then fails to parse and is skipped like any broken one. Shopify product pages stay `blocked-by-site` until an HTTP/2 transport is decided.

## 2026-11-12 — The whole backlog is approved, in waves, with every recommended option

**Why:** the owner wants every open issue built, the JSON API and the desktop views included ("I want all of this built"), and approved the session's recommendations in one reply.
**Decision:**

- Outfit rules: `docs/plans/2026-11-12-generator-rules.md`.
- Desktop Styling and Calendar: `docs/plans/2026-11-12-desktop-styling-and-calendar.md`, CSS-first and one markup.
- JSON API: `docs/plans/2026-11-12-json-api.md`. #188 goes first; APNs later.
- Offline (#178): wears, washes and packing ticks queue while offline and sync on reconnect (last write wins); a new garment with its photo stays online-only.
- Safari (#244): the sign-out redirect sets a short-lived marker, and the login page sends `Clear-Site-Data` on its 200.
- Link import: HTTP/2 in the outbound fetcher gets its own issue and plan, keeping its pinned-address guarantees.
  **Consequence:** the frontend-pwa rule "unreachable writes are disabled, never dropped" gains an exception for those three queued writes, written into AGENTS.md with #178's change. Each plan's slices are its PRs.

## 2026-11-12 — Clear-Site-Data is relayed to the page a redirect lands on (#244)

**Why:** WebKit applies `Clear-Site-Data` only to the response a load ends on, never to a followed redirect, and sign-out, account deletion, a revoked cookie and a sign-in over another account all answer with one, so Safari kept the HTTP cache (selfies `private, immutable`, `/file/**`).
**Decision:** the redirects stay and keep the header (Chromium and Firefox apply it there). A root onSend hook (`createCacheClearRelay`, `src/web/auth/session.ts`) sets a 60 s httpOnly, Lax, Secure-less `cache_clear_pending` cookie on any non-document answer carrying the header, and the next whole HTML document repeats it once and clears the cookie. Decided on the finished answer, not in `endSession`, which runs before the gate picks a redirect; static paths, fragments and redirects never consume it. The worker deletes the header from every page copy it stores.
**Consequence:** any landing (the login page, the profile, a `safeReturnTo` target) needs no code of its own. In the installed app the worker's followed fetch of the auth POST is the landing that clears; its 303 re-navigation finds the marker spent. Not provable in Playwright's WebKit: verified on the owner's iPhone.

## 2026-11-13 — Root AGENTS.md: Commands keeps one-line comments, the detail lives in README

**Why:** the root AGENTS.md sat 5 bytes under docs-check's 30,720-byte cap, so the next standing rules (outfit rules' area row, the offline queued-writes exception) had no room.
**Decision:** each command in the root's Commands block keeps a one-line comment; flags, timings, what a tier needs and the gate's make targets and git hooks live in README's Development section (Scripts, "The gate's jobs and the git hooks"). The Workflow PR bullets are one; squash-only and fix-forward moved into `docs/workflow.md`.
**Consequence:** about 2.6 KB of headroom. A new command's detail goes to README, not the root's comment.

## 2026-11-13 — Styling at lg: the rows beside a preview, one markup (#468a)

**Why:** on a desktop the composer was a phone column stretched wide with a bar under it, and nothing showed the outfit as a whole (the plan's §2, owner-approved).
**Decision:** from `lg` the rows sit beside a sticky aside (the preview, then Shuffle and Save); below lg every new wrapper is `contents` and the preview `hidden`, so the 390 px page is the same boxes (pixel-identical against main) and `/styling` the same bytes for any device. The preview is a slot per row, drawn by the server and re-sent out of band with every rows answer; between them styling.js copies each choice in on snap-strip.js's new `snap-strip:chosen`, so it works offline and costs no request. Slots are found by row index, not role (two rows may share one).
**Consequence:** any answer that replaces `#styling-rows` must go through `renderRows` (it carries the preview). The weather fit line (468b) hangs off the same aside.

## 2026-11-13 — Typed refusals, the Actor, and a guard before the #188 moves (#188a)

**Why:** access checks live in route handlers and MCP tools, each wording its own 404 (`'Outfit not found'` four ways), so a third surface (the JSON API) would copy them again.
**Decision:** `NotFound(resource)` / `Forbidden()` are `HttpError` subclasses (`src/web/refusals.ts`), messages from one `refusal.*` table; `HttpError` gains `code`, defaulted from the status. `Actor` and `actorOf(request)` live beside the read-ahead in `sharing/access.ts`, the MCP `actorOf(ctx)` in `mcp/tool.ts`. guards.conf `[refusals]` (its own section, so its own ratchet key `guards.refusals.known`): `raw-refusal` refuses `new HttpError(403|404` everywhere but app.ts's not-found handler, domain modules included, since the typed refusal is the one spelling; `route-refusal` refuses `NotFound`/`Forbidden` built in a route or tool, which plain `raw-refusal` could not see.
**Consequence:** today's 52 raw sites are `known` lines, tagged with the 188b–f slice that deletes them; a parallel branch adding or removing one turns main red (fixed forward). devkit's `only-text` is per line, so a 404 prettier wraps onto its own line is unseen.

## 2026-11-13 — Outfit rules in the generator: one compiled rule list, pruned and mended (#21a)

**Why:** plan `docs/plans/2026-11-12-generator-rules.md`: "never A with B" and "always B with A" must reach every surface that suggests outfits, without a statement more and without changing anyone's ideas when they have no rules.
**Decision:** `outfit_rule` (one matcher column set per side; unique over the coalesced sides, since drizzle-kit cannot round-trip `NULLS NOT DISTINCT`) is read by `outfitRulesSql` inside `generatorMemorySql` and the goes-with inputs. The generator compiles the rules and `generator_avoid`'s pairs into one list (`compileRules`): never-rules in `compatible`, each garment's matched sides memoized; always-rules in `passes` plus one repair step per base, moot without a B that can be swapped in compatibly with the outfit's other garments (not just the locks: PR #501's review found a clashing B emptied Ideas); `alwaysCheck` builds the swaps and the repair picks from them, so the two cannot disagree. Never-rules prune by viability (a pool garment that breaks one with a lock) without changing the draw sequence, so the pinned output stands and `GENERATOR_VERSION` stays 1. A never-rule between two locks flags each idea `'breaks-rule'` with `brokenRules`, as the plan asks, which also applies to a locked avoided pair (it used to empty the page). Grantees get none: `browseIdea` passes no rules, as it passes no pairs.
**Consequence:** `IdeaGarment` carries `category` and `type`. Accessories are never drawn, so an always-rule whose B is a belt is moot unless the belt is locked. 21b adds the Style page's writer, which must check that a side's garment is the owner's and that a type belongs to its category; 21c renders the flag's rule text.

## 2026-11-13 — Queued writes replay through their own routes, answered 204 (#178a)

**Why:** the outbox (#178b) replays wears, washes and packing ticks after the phone was offline: it needs the tap's day, an answer it can read without paying for a page, and a guard against a record replayed into another account's session.
**Decision:** the five routes are `config: { queueable }` (`src/offline-writes.ts` lists them; the spec holds both equal). `day` is accepted from today − 7 to today, else 409 `too-old`/`future`; `markWashed` is `greatest(...)` (monotone, no undo). `X-Closet-Queued: <user id>` marks a replay: a mismatch is 409 `account` from a preHandler, nothing written; a replay gets 204 `X-Closet-Outcome: changed | unchanged`; the reason of a 409 rides the same header. `Idempotency-Key` is logged, never stored (the JSON API's model, a convention delta: no receipt table); `clientId` is accepted, stored only from #196a.
**Consequence:** the 404/409/401 a tap gets stay the replay's. The plan's "queued 2 h ago" log part is not sent by the contract, so replays log the key only. A new queueable write is one `config.queueable`, one `QUEUEABLE_ROUTES` entry and a row in `queued-writes.spec.ts`.

## 2026-11-13 — The outbox is the page's, built from TypeScript beside the worker, drawn by the server (#178b)

**Why:** wears, washes and packing ticks must survive a basement or a plane (owner, 2026-11-13: the laundry batch queues, sign-out confirms then discards, 7-day window); iOS has no Background Sync, and the collapse keys and answer table must not drift between the views that render a key and the page that replays it.
**Decision:** `views/assets/outbox.ts` (IndexedDB, replay on reconnect, load and visibility; `navigator.locks` across tabs) is bundled by esbuild into `public/js/outbox.js` (gitignored, like `sw.js`) and imports the pure rules from `src/offline-writes.ts`, which the views use too. A queueable control is `data-offline-queue` plus a region whose other state is a server-rendered `<template data-outbox-state>`: the script picks, never draws. Failures stay in a notice until dismissed; another account's page deletes records unsent. The exception to "unreachable writes are disabled, never dropped" is in AGENTS.md's project rules.
**Consequence:** a new queueable write is a route kind (178a) plus `queueForm`/`outboxRegion` on its control and a row in `queued-writes.spec.ts`; an integration assertion that a state is absent reads `shownMarkup`. The worker's own deletion and refetch are 178c's (`src/web/shell/outbox.md`).

## 2026-11-13 — A tap behind a waiting record goes through the outbox; replays name themselves to the session gate (#178b review)

**Why:** PR #507's review: online, a tap past a record still backing off or in flight landed first and the older replay then overwrote it (Wore today, 503, Undo: worn again). And on the plain-HTTP twin (no Fetch Metadata) a replay without a session got the navigation's 302, opaque under `redirect: 'manual'`, and was failed for good instead of kept for sign-in.
**Decision:** one rule, `goesThroughOutbox` (`src/offline-writes.ts`): offline, or any key of the tap pending, the tap is queued (collapsed over the old record) and drained at once after a drain in flight; an answer is written back only to a record still queued (`settle`), and a replaced record is never sent. The drain lock waits instead of `ifAvailable`. The session gate treats `X-Closet-Queued` (`REPLAY_HEADER`) as a script request (401); `replayVerdict` keeps a status-0 answer like a 401.
**Consequence:** no control may decide its own online/offline path: `route` in `views/assets/outbox.ts` is the only one (over the store since the next entry). A new client of the queued-write routes sends `REPLAY_HEADER`, not Fetch Metadata, to be told 401.

## 2026-11-13 — The outbox's store is its only truth, and one scheduler starts every drain (#178b review 2)

**Why:** PR #507's second review: a tab's in-memory record list disagreed with IndexedDB (a failed put left a phantom pending record that sent every later tap on its key to the outbox) and with other tabs (a second tab's online tap raced the first tab's record); a write queued at `htmx:sendError` while the probe still said online was never drained; a hung replay held the drain lock, and sign-out behind it, forever; a failed record left its control showing the unsaved state.
**Decision:** no record copy in memory: every tap decision (`routesThroughOutbox`), the cap (`enqueue`) and every render read the store as committed, and every write posts on a BroadcastChannel so other tabs re-read (and drain after a put). Taps are held at `htmx:confirm`/`submit` for that read, then sent (`issueRequest`, `requestSubmit`) or queued, serially per tab. `schedule()` is the only drain trigger (enqueue, reconnect, load, visible, another tab's put, the backoff); each replay is aborted after `REPLAY_TIMEOUT_MS` (15 s) as a retry; sign-out waits at most 5 s. A failed record's region shows the server's markup again (`data-outbox-intent` says what to put back) and `outbox:synced` fires for failures too.
**Consequence:** a new decision about the queue reads the store through `OutboxStore`, never a cache; the replay timer is `setTimeout`, not `AbortSignal.timeout`, so Playwright's clock can jump it.

## 2026-11-13 — The Calendar week is a grid from lg, from the same markup (#467)

**Why:** a desktop week read as a 40rem column of seven stacked days; `/calendar` is a cached tab root, so a `?view=` page would be another cache key that fails offline, and the server cannot see the width.
**Decision:** CSS only: the days' wrapper is `lg:grid-cols-7` with a row per week occasion (`weekOccasions`, template plus used, pure); each day a subgrid; pieces placed by `lg:row-start-*` inside `contents` cell wrappers, keeping the phone's DOM order (entries, then open slots) rather than interleaving them by occasion. Empty cells from today on hold a desktop-only "+ Occasion" opener; past empty cells render nothing. `PageMain` gains `agenda` (narrow, wide from lg).
**Consequence:** the phone renders pixel-identical (390 px screenshots against main); desktop focus order is the phone's, so an open slot can be focused after an entry drawn below it. A seventh occasion means a longer `WEEK_ROWS`/`ROW_START` table.

## 2026-11-13 — Outfit rules on the Style page: one select per side, its options the schema (#21b)

**Why:** the plan's §4: the owner adds and removes rules as a native form on a phone, with no script, and a side is a garment, a category (and maybe its type), a colour or a pattern.
**Decision:** each side is one `<select>` whose options are every valid matcher, spelled only by `ruleSideValue` (`garment:<id>`, `category:<c>[:<type>]`, `color:`, `pattern:`); `OutfitRuleBody` accepts exactly those literals plus the garment pattern, so a type outside its category is a 400 from the schema, not a check in the writer. `addOutfitRule` is one statement like `avoidPair` (the garments the actor's, locked `FOR SHARE`, else `NotFound`; `on conflict do nothing` answers a duplicate with the form's message); it and `deleteOutfitRule` take an `Actor` and throw the typed refusals, per #188a. "Allow again" reuses `POST /outfits/ideas/allow`, which now takes a `returnTo` (`safeReturnTo`). The page stays 2 statements.
**Consequence:** a never-rule's sides are stored in one order (`storedSides`, comparing the columns as the unique index does), so "never B with A" is the duplicate of "never A with B" and the list may show the sides swapped from how they were typed; an always-rule keeps its order (directional). The accessory note is CSS (`data-undrawn` on options outside `DRAWN_ROLES`). The page's toast flag is now `?saved=profile|rule-added|rule-removed|pair-allowed`.

## 2026-11-13 — A broken rule is named wherever it shows, and a flagged idea never "fits" (#21c)

**Why:** 21a's generic "Breaks one of your outfit rules" chip did not say which, and MCP's `suggest_outfits` answered `fits: score === 0`, true on a flagged idea; Muse also had no way to read the rules it must keep.
**Decision:** one wording, `src/web/style/labels.ts`: `brokenRuleLabels` ("Breaks: Never {a} with {b}", a chip per rule) on Ideas' `Reasons` and Styling's Shuffle (`StylingModel.broken`); the rule's garments are named from the idea's own (a broken rule is two locked garments'), so no read is added. MCP `fits` is the card's, `problems.length === 0`, with `brokenRules` beside it. `get_style_profile` adds `outfitRules` (kind, `a`, `b`, `sentence`) and the gallery's `avoidedPairs`, still one statement. No write tool (plan §4).
**Consequence:** only Shuffle locks two garments today, so Ideas, Today and `suggest_outfits` (one lock at most) cannot show a flagged idea yet; their code is correct by construction, proven only on Shuffle (`styling.spec.ts`). The generic `gallery.problem.breaks-rule` string is gone.

## 2026-11-13 — Styling's fit line loads on intersect, desktop only (#468b)

**Why:** plan §2 (owner decision 3: the weather fit line, desktop first): Styling should say how the rows' outfit meets the day, while `/styling` stays a byte-stable tab root and a phone, where the line is hidden, pays nothing.
**Decision:** `GET /styling/fit` (only with `WEATHER_ENABLED`) answers `assessOutfit` for `aimIdeas`' day in the gallery's words (`gallery/chips.tsx`, shared with `Reasons`), in one statement: `rowWeatherSql` under the rows' one carry rule, beside ideasFor's own `weatherColumn`/`weatherFrom` (split out of `ideasColumns`/`ideasFrom`, so both read a day the same way). The slot triggers on `intersect once`, not the plan's `load`, and on `styling:outfit-changed`, which styling.js sends only when a choice changed the preview and the slot is shown, not `snap-strip:chosen from:#styling-rows` (that element is replaced by every rows answer, and the event fires on every first watch). Rows answers send the slot out of band to reload it.
**Consequence:** the slot's request is cached by the worker like any fragment (`|hx`); offline it dims and says so. Formality is not judged (weather only). Showing it on a phone later is a CSS change and dropping the `offsetParent` gate.

## 2026-11-13 — The garment access path takes an Actor; an unseen wardrobe reads as what the caller named (#188b-1)

**Why:** #188's plan §4: the domain function enforces access and throws the typed refusal, so pages, MCP and the API refuse alike; garments first, reads before writes (the L area split, 188b-2 the writes).
**Decision:** `authorizeWardrobe(db, actor, ownerId, need, unseen: Resource)` throws `NotFound(unseen)` / `Forbidden()`; the read ahead rides on `actorOf(request)`, so statement counts hold. `requireGarment(db, actor, { id, ownerId }, need)` reads an unseen wardrobe as "Garment not found" (a page's garment URL); MCP names the wardrobe, so it keeps "Wardrobe not found" via `wardrobeFor` then `garmentIn(db, access, id)`, which takes only an authorized `WardrobeAccess`. `garmentGuard(db)` gains `authorize.garment(request, need)`, so the wears plugin and every `authorize(request, need)` call stay as they were. `Forbidden` takes a `reason` from its own table (search_garments' needs-wash keeps its explanatory message). The wishlist inbox's unseen wardrobe is now "Wardrobe not found" (it was "Not found"; status unchanged).
**Consequence:** search_garments parses before it authorizes, as a page's schema does: a malformed type is a 400 even on a wardrobe the caller cannot see. The garment write paths still call `garmentNotFound()` themselves until 188b-2.

## 2026-11-13 — Metrics are a cleanup-round report; devkit's friction cuts synced

**Why:** the owner: a per-PR ratchet is overkill; refactor/cleanup rounds can read it instead (devkit#497, devkit#498, devkit decisions 2026-11-13). Tighten commits and the `metrics-rebaseline` label cost turns and caught no defect.
**Decision:** devkit synced to 1ee0e26. `make ci-metrics` prints WORSE/BETTER and exits 0; `GATE_JOBS_METRICS` and `TIER_BUDGET_ENFORCE` wording are gone, docs caps and tier budgets only warn. Floors only warn now too, so a lost test glob shows as a FLOOR warning in the tier output rather than a failure: read the warnings.
**Consequence:** no per-PR `make metrics-tighten` or label; a cleanup round runs `make ci-metrics` and tightens. Earlier entries naming the label are history.

## 2026-11-13 — Device tokens: one credential table, a kind per surface, a password change behind the row lock (#189)

**Why:** plan `docs/plans/2026-11-12-json-api.md` section 3: native clients need bearer tokens that `/mcp` refuses, and the plan check found that a password change could miss a token minted concurrently, and that a mint could outlive a password changed after it was checked.
**Decision:** `personal_access_token.kind` (`mcp` | `device`, default `mcp`). `authenticateToken` scopes by kind. `MAX_ACTIVE_TOKENS` (20) counts per kind, over rows in force. At the cap an agent mint is refused and a device mint evicts the least recently used (`coalesce(last_used_at, created_at)`, then the lowest id; a minute's resolution, since the last use is written at most once a minute), logged. `updatePasswordHash` becomes two statements in a transaction: the hash first (the row lock), then the revocations. `createToken` rechecks the caller's full verified hash under the same lock (`password-changed`). Revoking an agent token or a device asks for no password, a deliberate step-up exception: it only narrows access, and minting stays password-gated. A revoke that finds nothing redirects with a notice (no 404 page).
**Consequence:** change password costs 5 statements (was 2; ratchet rebaselined). #190's sign-in must pass the hash it verified. Once a device-authenticated caller can mint, `createToken` needs an `excludeId` so a device never evicts itself. Rolling the code back past this change once #190 mints device tokens would let `/mcp` accept them (the older `authenticateToken` ignores `kind`).

## 2026-11-13 — A push subscribe takes the user's row lock and rechecks its session under it (#512)

**Why:** after #189 a token minted during a password change was revoked, but a subscribe took only the foreign key's share lock, which a password update does not wait for: a subscription committed meanwhile outlived the new password.
**Decision:** `upsertDevice` is one insert-select from the user's row `for no key update`, only while `right(password, 8)` equals the session's `pwf` (`sessionFingerprint(request)`). The session's fingerprint, not the full hash: it is what the gate trusts, and a subscribe has no password check to carry a hash. `no key update` serializes with the password's update without holding up other inserts' foreign-key checks on the user. A refused subscribe answers as the gate answers an ended session's fetch (`endSession` + bodiless 401, `loginRequired`).
**Consequence:** still one statement (the subscribe's budget holds). Specs that make a device outside a request go through `subscribeAs` (harness). Any new writer of something a new password must end follows the same shape.

## 2026-11-13 — The worker deletes the queue only at a confirmed sign-out, refetches what a sync changed, and tells the tabs (#178c)

**Why:** the plan gives the worker the session boundary and the refetch (`OUTBOX_SYNCED`), but not which boundaries, which pages, or how the refetch meets `freshness.js`'s `REVALIDATE_PAGE` on the same page.
**Decision:** the worker deletes every record at a sign-out or account deletion that redirected, and other accounts' at a claim for a new owner; a revoked session and an auth POST with no answer keep them (a lost queue is the user's taps, a lost cache only a refetch). The refetch takes only allowlisted write paths (`syncedWritePaths`), renews every cached page that draws one (`showsQueuedWrite`), the sender's included, then posts every controlled tab the copies that changed with their markup (`PAGES_RENEWED`), which `freshness.js` swaps in like a revalidation. A `REVALIDATE_PAGE` after the renewal would find nothing new, so the page's `outbox:synced` revalidation is gone (it replaces 178b's "fires for failures too": a failure's region is put back by the outbox). Skipping only the sender's page left a stayed-put sender's copy stale and every other tab unswapped. The claim's rule is `queuedWritesGoneAtClaim`, compared as stored: X-Page-Account and `data-account` must stay one spelling. The database's definition is one module both bundles import (`views/assets/outbox-store.ts`).
**Consequence:** a new page that draws a queued write's state gets a row in `showsQueuedWrite` and its spec; a new reader or writer of the outbox opens it through `outbox-store.ts`, never its own `indexedDB.open`.

## 2026-11-13 — The garment writes take an Actor and refuse themselves (#188b-2)

**Why:** #188 section 4 after 188b-1's reads: every garment write handler and MCP write tool still turned an outcome into `garmentNotFound()`, a 409 or a raw 404 itself, so the API would copy each.
**Decision:** `wardrobe/garment-actions.ts` holds each write as `(db or deps, actor, address, input)`: authorize (`garmentWardrobe`, or `requireGarment` where the write needs the stored garment), call the owner-scoped query, throw `NotFound`/`Forbidden`/409 with a `logDetail` (the error handler and MCP log it, so callers no longer log refusals). `buyWishlistItem` does the same in `wishlist/purchase.ts`; asking for the archive is `purchaseNeed` = ownership, which replaces the route's raw 403. A page that needs the wardrobe before the write (a form's audience, a refused form) asks its guard first; the writer's check is then free (own wardrobe, or the read ahead), so statement counts hold. `GarmentAddress.unseen: 'wardrobe'` keeps MCP's "Wardrobe not found". The order review's gate is a preHandler hook answering `reply.callNotFound()` (the app's own not-found handler, not a hand-built 404).
**Consequence:** new resources `draft`, `need`, `orderItem`, `repair`; the mask save's vanished photo now reads "Garment has no photo" (status unchanged). Not moved: create and clone (no refusal of their own in the handler), the add-photo upload, add_garment_from_link (authorizes before its rate limit, said at the site).

## 2026-11-13 — Capsules and the Muse inbox take an Actor and refuse themselves (#188c)

**Why:** #188 section 4, order item 3: the capsule routes, the inbox's decisions and need page, and the capsule and Muse MCP tools each turned an outcome into their own 404 or 409 (`'Not found'` in the inbox, `'Capsule not found'` spelled twice).
**Decision:** `capsules/capsule-actions.ts` (`requireCapsule`, `capsuleIn`, create, rename, delete, `setCapsuleMembers`, `setGarmentCapsules`; `capsuleNotFound` moved there) and `wishlist/suggestion-actions.ts` (`requireNeed`, `makeDecision` over decide's page decisions, and Muse's `checkSuggestionRoom`, `markSuggestedPick`, `createNeed`, whose 409 wordings moved from the tool) take `(db, actor, address, input)` and throw the typed refusals; `goesWithCloset(db, actor, id)` throws `NotFound('wishlistItem')` ("Not on your wishlist", unchanged). Create and rename still ask the guard (rename the capsule) before the form, so a refused form is drawn only for the owner; the writer's own check is then free, and statement counts hold.
**Consequence:** an unseen wardrobe now reads as what the URL names: a decision's "Garment not found" or "Need not found" (was "Not found" or "Wardrobe not found"), the garment page's capsule toggles "Garment not found" (was "Capsule not found"); statuses unchanged. suggest_outfit's refusals are the outfit writer's (`proposeOutfit`) and move with outfits (188d). `[refusals]` known: 24 lines (37 sites) to 19 (29).

## 2026-11-13 — The API is a surface, named by the route or its path, and answers problem+json (#190)

**Why:** `config.bearer` was read in three hooks, each deciding alone that a request was not a page; a second bearer client (`/api`) and its unmatched paths needed the same answer everywhere. A first build read the cookie on `GET /api/v2/x`: the static files' `GET /*` wildcard matched it, so `is404` was false.
**Decision:** `config.surface` (`page`|`mcp`|`api`) replaces `bearer`. The root onRoute hook `assignSurface` stamps `api` on every `/api/v1` route and stops the boot on any disagreement. `surfaceOf` reads the route's surface, else the path, in any case, so any `/api` request no route matched is `api`. The error handler answers `api` with RFC 9457 `{ type: about:blank, title, status, detail, code, requestId, errors? }`, built in `errors.tsx` (the guard's one `node:http` importer); `HttpError.retryAfterSeconds` sets `Retry-After`.
**Consequence:** a new bearer client is a new surface value, never a flag; `src/web/surface.ts`'s readers are the list to extend. An unknown `/api` path never echoes its URL.

## 2026-11-13 — One sign-in budget for both doors, and a per-account cap on the API's (#190)

**Why:** route-config limits are a counter per route, so the login page and the API sign-in would each give an address 5 guesses a minute. An API sign-in mints a token that lasts until revoked, so guesses spread over many addresses matter more there.
**Decision:** `SIGN_IN_LIMIT` is one `createRateLimit` checker (`signInLimit`, built in `webPlugin`) that both doors count on in onRequest: 5 a minute per address in all, the 6th a 429. The API door also counts `SIGN_IN_ACCOUNT_LIMIT`, 5 a minute per SHA-256 of the normalized email (preHandler, after the body). Both doors check through `checkSignIn`, one bcrypt comparison on every path.
**Consequence:** the page login has no per-account cap yet (an owner call: it would let anyone slow one person's browser sign-in). Registration keeps its own route-config counter.

## 2026-11-13 — The OpenAPI spec is committed and served as committed; swagger is a devDependency (#190)

**Why:** a Swift client generated from the spec needs every contract change to be a reviewed diff, and generating at boot would put a dev tool in the image and serve whatever the build happened to produce.
**Decision:** `npm run api:spec` (`scripts/api-spec.ts`) registers `apiPlugin` on a bare Fastify with `@fastify/swagger` (OpenAPI 3.1, `info.version: v1`) and writes `src/web/api/openapi.json`. `GET /api/v1/openapi.json` serves that file, imported. `scripts/api-spec.spec.ts` (unit) fails when the file differs from what the routes generate, and validates it. `requireContract` refuses a route at boot that lacks its operationId, tags, 2xx and problem responses.
**Consequence:** every `/api/v1` change runs `npm run api:spec` and commits the file. `Problem` is one shared schema (`addSchema`, by `$id`); a new shared resource schema can join it the same way.

## 2026-11-13 — Only our own words reach an error's answer and log line; the API authenticates before the body (#190)

**Why:** `describeError` passed any Fastify 4xx message through to the page, the problem's `detail`, MCP and the warn line; a body parser's message can quote the request (JSON.parse's SyntaxError names the bytes, a password's included; Fastify 5.12's default JSON parser happens not to). And the device-token check ran at preValidation, after the body was read, so a stranger got a 400 or 413 instead of the 401.
**Decision:** an HttpError's message and ajv's validation messages (rule and field, never the value) pass; every other 4xx gets a fixed `refusal.request.*` message by status, its `code` (or class name) as the log detail. `createDeviceTokenHook` is an onRequest hook, after `refuseQueryToken`. `isApiPath` (`src/web/api-path.ts`) is the one "is this /api" rule, read by `surfaceOf` and the worker's `bypassesWorker`.
**Consequence:** a 4xx that needs its own wording throws an HttpError. A multipart "request file too large" now reads "The request is too large".

## 2026-11-13 — Outfits, the calendar and the week plan take an Actor and refuse themselves (#188d)

**Why:** #188 section 4, order item 4: the outfit, calendar and week-plan routes and their MCP tools each turned an owner-only outcome (`'not-found'`, `'no-such-outfit'`, `ReplaceRefused`, `ProposeOutcome`) into their own 404 or 409, `'Outfit not found'` spelled five ways.
**Decision:** `outfits/outfit-actions.ts` (`requireOutfitPage`, `requireOutfit`, `editOutfit`, `removeOutfit`, `reactToProposal`, `proposeOutfitTo`, `outfitNotFound`) and `calendar/entry-actions.ts` (`planOutfit`, `markEntryWorn`, `requireEntry`, `removeEntry`, from the deleted `writes.ts`) take `(db, actor, id, input)` over the owner-scoped queries with `actor.userId`; `replaceEntryOutfit`, `undoWeekPlan` and `allowPair` take the Actor and throw themselves (`isRefused`/`replaceRefusal` gone). Private records ignore the share read ahead: a VIEW or MANAGE grantee is a stranger, a 404, never a 403. New resources `weekPlan`, `avoidedPair`, messages unchanged. The ideas' feedback route is registered only with `WEATHER_ENABLED` (it was a hand-built 404).
**Consequence:** a refused replace now rolls back whole (a pick's proposal adoption before an already-on-the-day 409 no longer commits) and logs through the error line's `logDetail`, not its own info line. Not moved: `pickIdea`'s `'not-found'` (garmentsGoneError at pickTo, Wear this, pick_outfit), `avoidPair`. `[refusals]` known: 19 lines (29 sites) to 11 (16).

## 2026-11-13 — Saved looks: a table of their own, private photos through one sender, a link kept when the site refuses (#22a)

**Why:** plan `docs/plans/2026-11-13-inspiration-library.md` §3 and §7: a look is the owner's taste (owner-only), a whole picture (no cutout), and most social pages refuse our fetcher.
**Decision:** `inspiration` (photo, link or both, by check) and `inspiration_piece` (roles, types, colours, patterns checked against `properties.ts`; no array default: drizzle-kit reads `'{}'` back as drift). The photo is a `file` row inserted `unwanted`, `ON DELETE CASCADE` to the look, counted by `photoIsReferenced`, refused by `publicPhoto`, served by `/inspiration/photo/*`. Selfies' owner-only image answer moved to `sendPrivatePhoto` (`src/web/files/private-photo.ts`) and `SelfiePhoto` became `PrivatePhoto`, so the next private photo reuses both. A pasted link's pending photo is claimed in the look's transaction; a 502 refusal or a page without a readable photo saves the link alone with `?unread=`; a 400 refusal saves nothing. The link route has a `LINK_IMPORT_LIMIT` checker of its own, as the order mail does.
**Consequence:** a new private photo kind joins `publicPhoto`, `photoIsReferenced`, `photo-ref-guard.spec.ts` and goes through `sendPrivatePhoto`. Looks have no per-user cap (garments have none either).

## 2026-11-13 — devkit is pinned and materialized, no longer vendored (devkit stop-vendoring canary)

**Why:** 37 of 77 commits in 30 days were "Update devkit to …" PRs of ~150 files through the hooks; devkit's plan `docs/plans/2026-11-13-stop-vendoring.md` (owner decision 2026-11-13) keeps the guarantee that a commit names the exact devkit it was checked with, at a one-line bump. closet is its canary.
**Decision:** `devkit/` is untracked and gitignored (`/devkit/`, `/devkit.*`); `.devkit-rev` keeps its two fields; `.devkit-bootstrap.sh` (byte copy of devkit's template, held by devkit-check) materializes it, run by the Makefile's first-lines include stanza and by the hooks. No eslint, vitest, knip, tsconfig or Dockerfile path changed (no COPY names `devkit/`).
**Consequence:** a fresh worktree needs `make install` before a bare `npm test`; an old commit needs `rm -rf devkit` before checkout. The migration itself ran devkit's own `bin/devkit-sync.sh --stage <full sha>` from a devkit checkout (a short sha fails its `git fetch`). Rollback is `rm -rf devkit` first, then reverting the migration PR: git refuses to re-add the tracked `devkit/` files over the materialized untracked one. Lane branches cut before this merges hit a one-time modify/delete conflict on `devkit/*` if they touch it (resolve by deleting; the bootstrap refills it). The Makefile stanza makes the include depend on the stamp and `devkit/bin`, so a half-filled `devkit/` heals on the next make. Actions jobs run `./.devkit-bootstrap.sh` after checkout with `DEVKIT_READ_TOKEN` (devkit is private; the owner adds the secret).

## 2026-11-13 — Recreate this look: ranked, then re-picked to go together; pieces as one kind select (#22b)

**Why:** plan `docs/plans/2026-11-13-inspiration-library.md` §4: a look's pieces matched to the closet must also go together, and a piece's type must always be its role's without a redraw that would fight the autosave.
**Decision:** `recreateLook` (`src/wardrobe/recreate.ts`, pure, no seed: every tie ordered down to the id) ranks per piece by type, colour (main over accent, `CLOSE_COLORS` below equal), pattern, then available, rested, id; a match must share the type or a colour. The closest set must keep `colorsGoTogether` and the never-rules (avoided pairs included) with no garment twice; otherwise the sets fewest steps down the rankings are tried, the loudest piece first, bounded (`SEARCH_DEPTH`, `MAX_TRIES`), else the closest are kept and the pieces named `unfixed`. What the look's own pieces break (judged as garments) is excused, as locked garments are in the generator. Availability ranks, never filters: a look is recreated from what the owner has. The form's `kind` is `role` or `role/type`; colours are two selects (main, second), so the cap and the order hold by construction; colours got `property.color.*` labels.
**Consequence:** MCP's `get_inspiration` (22d) calls `recreateLook` over `recreateInputs`; 22c gives the strips a `name` and writes `matched_garment_id` (a piece's edit already clears it).

## 2026-11-13 — Trips and packing take an Actor and refuse themselves (#188e)

**Why:** #188 section 4, order item 5: the trip routes, the trips MCP tools and the gallery's pick for a trip each turned `'no-trip'`, `'not-a-trip-day'`, `'no-outfit'` or a miss into their own 404 or 400, the day's 400 worded three ways (MCP paid a second statement to name the dates).
**Decision:** `trips/trip-actions.ts` (`requireTrip`, `requireTripPage`, `requireTripModel`, `requireAddOutfitPage`, `editTrip`, `removeTrip`, `locateTrip`, `planTripOutfit`, `pickIdeaForTrip`, `takeOffTrip`, `wearTripOutfit`, `packTrip`, `packTripItems`, `addTripItem`, `removeTripExtra`, `copyTripExtras`; `tripNotFound` moved there from `validation.ts`) take `(db, actor, address, input)` and throw `NotFound('trip')`, `NotFound('outfit')`, the day's 400 (`trips.NOT_A_TRIP_DAY`, the dates from the lock's `NotATripDay`) and "Wore it"'s 409 (now i18n). Trips are private: grantees are strangers. The queued checklist routes still refuse before `isReplay`, so a replay of a gone trip is the 404 it was.
**Consequence:** the page and gallery's day 400 now names the trip's dates (was `body/day`/`body/for must ... day of the trip`); plan_trip_outfit's unholdable garments are `garmentsGoneError`'s named refusal like pick_outfit's (was "A garment is not in your closet"). `[refusals]` known: 11 lines (16 sites) to 8 (12), none an area slice's but sharing and sizes (188f).

## 2026-11-13 — The last refusals: sharing, sizes, selfies and the account typed; NotServed for paths a route answers as absent (#188f, #188g)

**Why:** #188's guard still held 12 raw 404s outside an area slice. Seven were access or existence decisions; five were a public route saying a path does not exist (the image server's non-photo or private name, an unknown share id, bytes missing from storage, /metrics through a proxy), where no actor asks and a resource word would change the bare body those routes always answered.
**Decision:** `removeShare`, `updateBrandSize`, `deleteBrandSize`, `attachSelfie` and `removeSelfie` take the `Actor` and throw `NotFound` (`share`, `brand`, `calendarEntry`, `selfie`); `updatePasswordHash` and `lockOwner` throw `NotFound('account'|'wardrobe')`. The five request concerns throw `NotServed` (`refusals.ts`: 404, the status text, no resource), allowed only at the sites guards.conf `@not-served` lists, each with its reason in the rule's comment: an only-text allow list, not a `known` count, since they are design, not debt.
**Consequence:** the `[refusals]` known list is empty. Messages changed: removing a share the user is no party to reads "Share not found" (was "Not Found"); statuses and every public `/file/**` and `/metrics` body unchanged. A new site answering a path as absent adds its file to `@not-served` with its reason; an access refusal is never NotServed.

## 2026-11-13 — A look's choices live in matched_garment_id; Save is pickIdea; Find this makes no product link (#22c)

**Why:** plan `docs/plans/2026-11-13-inspiration-library.md` §4 and §7.5: the match view saves the chosen set as an outfit and turns a missing piece into a wishlist item at once, and a double tap must not make two of either.
**Decision:** `matched_garment_id` holds whichever garment was chosen for a piece: the closet garment the save recorded, or the wishlist item "Find this" made (a wishlist piece shows "On your wishlist" with no strip; once bought it is a closet match like any). No column for "None": it is stored as null, so the page offers the closest again. Save is `pickIdea` inside one owner transaction with the look locked and the choices recorded by one guarded `UPDATE ... FROM (VALUES ...)` (owner's garment, the piece's category), so the once-per-garment-set rule is the double-tap guard. Find this locks the piece row, then asks in a second statement whether its match is already on the wishlist (a single statement's snapshot would miss a twin's commit). The item has **no product link**, unlike the plan: a look's page is not a shop, and Muse's never-again rule compares products by link; the look goes in its notes.
**Consequence:** "Save with wishlist pieces" (plan §4) is not built; MCP's 22d tools read `matched` from the same `lookJsonSql`.

## 2026-11-13 — Piece edits take the look's lock; wishlisted pieces leave the assignment (#22c review)

**Why:** a piece's autosave raced the save (a role changed under it, a top recorded for a bottom), and one joined `FOR UPDATE` statement reads the pieces from its start snapshot, not after the wait. A wishlisted piece in `recreateLook` reserved a garment a later piece needed.
**Decision:** `updateInspirationPiece` runs in a transaction under `lockOwnLook`, the save's lock; `lockLookForSave` locks, then reads roles in a second statement. The GET passes only unwishlisted pieces to `recreateLook` and maps results back.
**Consequence:** a save after an edit sees the edited role, and its category check refuses a stale choice (409).

## 2026-11-13 — Recreate: saved choices are pinned in the matching, duplicates are refused

Why: a saved garment (`matched_garment_id`) lived outside `recreateLook`, so truncating to the top three could drop it, and two strips could default to or post one garment, which `pickIdea`'s Set dedup silently collapsed.
Decision: `recreateLook` takes `saved` per piece; a saved garment that still matches is that piece's only candidate in the assignment and leads its matches, and no other piece is offered it. `saveRecreation` answers 409 for one garment on two pieces.
Consequence: the page's defaults are unique by construction; the view no longer picks the saved garment itself.

## 2026-11-13 — API parity is one reviewed manifest, not a flag on each route (#191)

**Why:** the plan (2026-11-12-json-api.md section 5) had each page write route declare `config.operation|webOnly|apiPending`, and an `api.pending_routes` ratchet key. Metrics are report-only since devkit 2026-11-13, so a ratchet would gate nothing, and a config on every write route across the feature plugins would scatter what the issue asked for: one reviewed allow-list.
**Decision:** `src/web/api/operations.ts` holds `OPERATIONS` (every operationId, enforced at boot by `requireContract`), `PAGE_WRITES` keyed `METHOD /template` (an API twin, a named web-only reason, or `pending` #192–#195) and `MCP_WRITES` (listed, `agentOnly` for Muse's round). `api-parity.spec.ts` is the gate: unclassified, stale and dangling-twin lines fail, the way `authorization-coverage.spec.ts`'s EXEMPT does. Refusal parity is a matrix route's `api` twin, replayed by `describeMatrix` on the group's own database.
**Consequence:** `POST /auth/login` and `/auth/logout` are the only twins today (`signIn`, which shares `checkSignIn` with the login page, and `signOut`); no matrix route carries `api` yet, so the replay first runs with #192. The pending count shrinks as lines turn to `api`; nothing counts it. Saved looks (#22) are filed under #193.

## 2026-11-13 — The API's garment reads: searchGarments, the page's reads, the share read with the token (#192a)

**Why:** plan section 6 named `gridPage` plus `readFilterOptions` for `GET /garments`, but the grid's reader drops what does not apply (URL state), while a client names its filters, as MCP's `search_garments` does; and a grantee's API read paid a share lookup the page saves (#170), one statement over its twin.
**Decision:** `GET /api/v1/garments` calls `searchGarments` with MCP's filter names (`searchFilters`/`checkedType` moved to `wardrobe/garment-search.ts`, i18n), and `garmentSummaries` reads the garment page's photo (one join), which MCP leaves out. `GET /garments/{id}` is `requireGarment` + `garmentContext`, mapped by `garment-resource.ts`. `authenticateToken` takes `shareOf` (`shareToReadAhead`, now without a known user) and reads the share beside the token; `actorOf(request)` takes the device token's user on the api surface. Cursors are `idCursor` (base64url `id:<n>`, `src/web/api/resource.ts`); nulls are dropped by `withoutNulls`, since Fastify serializes a null through a `string` schema as `""`.
**Consequence:** both reads cost 3 statements for the owner and a grantee, as their pages. The filter modal's choices (`readFilterOptions`) have no endpoint yet; a native filter sheet needs one (192b or later). `authorization-coverage.spec.ts` counts a matrix route's `api` request as coverage.

## 2026-11-13 — A share never writes without a same-origin confirmation; MCP tags looks by keeping equal pieces (#22d)

**Why:** a manifest has one `share_target`, so links and photos share one multipart POST; a first version had the service worker relay it to the server, but the worker cannot tell Android's share from a cross-site page auto-submitting the same form (no client id, no readable Origin), and its relay carried our Origin and the cookie: a CSRF bypass saving a look in the victim's account, repeatable, up to 100 MB a post.
**Decision:** with `PWA_ENABLED` the target is `POST /inspiration/share`, answered **only by the worker, never sent on** (`receiveShare`, `share-target.ts`; no server route): the first `image/*` file (at most 20 MB) is kept in Cache Storage (`shares-v1`, a session cache, one share, an hour) and the answer is a 303 to `GET /inspiration/share/confirm#<id>` (a fragment: never sent or logged), whose **Save look** is a native post to the existing `POST /inspiration` (same-origin, `fileSize` 20 MB); no photo is a 303 to the link page with the link only. Without the worker the target stays the GET, links only. `set_inspiration_pieces` keeps a stored piece equal to one asked for (its position and choice too) and adds the rest after the highest position, so a stale match view never posts onto a different piece; `add_inspiration` is the paste's writer, so a blocked site saves the link and answers `unread`, not an error.
**Consequence:** a cross-site share can at most show the victim a photo they must choose to save. The share sheet is proven only on a phone. A share while signed out is lost (the sign-in drops the stash). The auth posts' relay has the same flaw (#542, its own fix).

## 2026-11-13 — The share target's server fallback is the one Origin-less page route (#22d review)

Why: with no controlling worker (storage cleared, not yet installed) Android's share post reaches the server with no Origin; the same-origin hook's 403 left the person on an error page.
Decision: `POST /inspiration/share` writes nothing and answers a 303 (link page, or `confirm#not-opened` for a photo, whose bytes it never reads); it says `config: { stateless: true }`, the hook's one page exemption, allowed only on `STATELESS_ROUTES` (the boot refuses any other). Save look opens 800 ms after the preview is decoded and visible and refuses taps begun earlier; a shared photo is deleted by the look's page, not on submit.
Consequence: a new Origin-less route is a reviewed CSRF exemption with a list entry and a no-write spec; a photo shared without the worker must be shared again from the open app. #542's stop listener answers the share target alone, on the device (`navigationPostAnswer`); every other navigation post is the browser's.

## 2026-11-13 — Every synced write takes its owner's lock first, one release before the sync triggers (#196a-1)

**Why:** the sync triggers (#196a-2, plan 2026-11-12-json-api.md §7) bump a per-owner revision by updating the owner's `user` row from inside the write, after the written row is locked. Garment, trip, capsule, size and photo writers locked their row first, so the bump would have closed deadlock cycles with owner-first writers (`pickIdea`, `deleteOutfit`'s cascade into a trip, `swapPhoto` against a cutout result).
**Decision:** every write to a synced table takes the owner lock before any other row lock, folded into its existing first statement (`ownerLockCte`, `src/db/owner-lock.ts`: no new statements), and marks the transaction once the row is held. A test-only guard on every spec database (`test/support/sync-guard.ts`) refuses a synced write without the mark; fixtures write through `asFixture`. The migrations (columns, tombstones, triggers that raise on an unlocked write) are #196a-2.
**Consequence:** **#196a-2 merges only after #196a-1 is deployed**: its strict triggers would fail every write of a build that predates this one, during the deploy overlap or a rollback. A rollback two releases back (to before #196a-1) onto the trigger schema is unsupported. Inspiration (#22) is not synced: its API endpoints decide that later. The guard catches forgetfulness, not malice. Review found two traps: `ownerLocked` counts the CTE's rows, since an `exists` locks only the first of several owners (account deletion's set), and a write that deletes a row the owner's holder also deletes (a pending photo's claim) takes the owner first too.

## 2026-11-13 — Every owner lock bounds its waits; a name is locked only behind its owner (#196a-1, review 2)

**Why:** folding the owner lock into garment, wear, trip, capsule, size and cutout writes made them wait on the holders `lockOwner`'s writers wait on (planMyWeek, the re-plan, deleteOutfit), but only `lockOwner` set `lock_timeout`, so a folded wait ran to statement_timeout and answered a 500. The discard and the look's save still took the photo name before the owner.
**Decision:** `ownerLockSelect` always sets `lock_timeout` (`OWNER_LOCK_TIMEOUT_MS`, now in `src/db/owner-lock.ts`); `describeError` answers any 55P03 as `OwnerLockTimeout`'s 503 (moved to `src/web/errors.tsx`), `ownerTransaction` still throws it naming its writer for the jobs that defer on it. `lockPhotoName` is gone: `lockOwnerAndPhotoName` (one statement) is the only name lock; the discard locks the uploader, whose deletion deletes the row.
**Consequence:** account deletion and the cutout job's row writes now give up after 5 s behind a held owner lock (a 503; a job's lease lapses and it reruns) instead of 15 s. Neither old taker deadlocked (they took no lock after the row), but the old look's save beside a deletion left a `file` row the cascade dropped with its bytes unreturned.

## 2026-11-13 — The API's garment writes: the form's reader shared, lean answers, set-state status (#192b)

**Why:** plan section 6 wanted `PATCH /garments/{id}` through "a JSON reader beside the form reader"; MCP's `update_garment` already had one (stored form values + changes, `formPost`, `readGarmentForm`), private to its tool file. Answering each write with the garment read again would cost statements its page twin (a redirect) never pays.
**Decision:** that reader moved to `wardrobe/garment-changes.ts` (`readGarmentEdit` for an edit, `readNewGarment` for a create or clone), the one path MCP and the API save by; `garment-api-input.ts` maps the resource-shaped JSON (`properties`, `careLabel`, `care`) onto it, and a form refusal is a 400 problem whose `errors` name `body/<field>` (`HttpError`'s new `validation`). Writes answer what changed (`{ id }` + `Location`, `{ ignored }`, `{ status }`...), never the garment. `PUT .../status` is set-state (`putGarmentStatus`: already there is a 200, not Archive's 409). The plan's `POST .../copies` for a clone is `POST .../clones`; `.../copies` is "add a copy" (quantity), as the pages name them. Bulk edit is `PATCH /garments`. `clientId` is accepted and logged, not stored, until #196a.
**Consequence:** every write costs what its page twin does, but PATCH: one more (it reads the garment it merges into, as `update_garment` does) and tags one less (`api-statements.spec.ts` pins each against its twin). Still `pending: '#192'`: the repair log, the photo routes (#192c) and the link import.

## 2026-11-13 — /api JSON bodies are validated without type coercion

**Why:** Fastify's ajv coerces types (`coerceTypes: 'array'`), so under `Nullable`'s null-first union a `0` became null: "never wash" (`care.washAfterWears: 0`) silently became the role's default on POST, PATCH and clone.
**Decision:** `jsonApiValidator` (`src/web/api/validator.ts`, @fastify/ajv-compiler with the root's options) is set on `apiPlugin`'s scope only: bodies validate as sent, querystring and params still coerce (`?limit=20`). `Nullable` is a plain `[T, null]` union.
**Consequence:** a client sending `"3"` for a number gets a 400 `validation`; page routes are unchanged.

## 2026-11-13 — The worker never answers a navigation post; our pages announce a session boundary (#542)

**Why:** the worker relayed the four auth posts (#239's fix) with its own fetch, which carries this site's Origin and the Lax cookie whoever started the post, so a cross-site form passed the same-origin hook: login CSRF, cross-site sign-out. The worker cannot see `Origin` or `Sec-Fetch-*`; `referrer` can be stripped.
**Decision:** design (a) of PR #543's plan, owner-approved: a fetch listener above every route stops every non-GET navigation (`isNavigationPost`), so the browser posts natively and the server judges the real Origin. The four auth forms carry `data-ends-session`; `pwa.js` posts `SESSION_ENDING` as one leaves and the worker drops the session caches (`waitUntil`; copies wait for the drop). The outbox holds sign-out and deletion to drain and discard. Rejected: a referrer-gated relay (rests on each browser's `FetchEvent.request.referrer`) and a pre-session token (cookie tossing from homelab siblings; we cannot use `__Host-`, cached login pages would serve stale tokens).
**Consequence:** #239 cannot recur (no worker fetch of a navigation). In the installed app the #244 relay's landing is the browser's own load, as in a tab, which supersedes 2026-11-12's "the worker's followed fetch is the landing". A navigation POST share target (#541) must take the same shape. Verify sign-out on the owner's iPhone.

## 2026-11-13 — Piece positions come from a per-look counter; the share's fields precede its photo (#541)

**Why:** adds numbered pieces from the highest stored position, so removing the top piece and adding another reused its position and a stale match view's choice landed on the new piece. A share's hidden link and title also followed the file input in the form, and its worker kept links POST /inspiration refuses (a 400 on every retry).
**Decision:** `inspiration.next_piece_position` (0050, backfilled to max+1) only grows; `takePiecePositions` reserves from it under the look's lock (400 at the smallint's end). The hidden fields come before the file; the server reads fields in any order (`storeUploadParts` drains the stream). `isStorableLink` (`link-text.ts`, no imports) is the one rule for the server and the worker.
**Consequence:** a stale save for a removed position is a 409. A share's unstorable link is dropped, the photo kept.

## 2026-11-13 — One global owner-lock order; account deletion deletes under its locks (#544)

**Why:** account deletion folded its `file` delete into its lock statement, whose READ COMMITTED snapshot predates the lock wait: a save that held the lock and committed meanwhile (the account's own garment photo, a grantee's save into its wardrobe) was invisible to the delete, and the user's cascade dropped that row with its bytes left behind. A MANAGE grantee's save locked the wardrobe owner but not the uploader whose deletion deletes the pending row, so the two raced. The suggested "own row first, then the owner set" is not one order: holding 5 while waiting on 3 deadlocks a save holding 3 and waiting on 5.
**Decision:** every transaction locks every account whose rows it writes in one statement, ascending, before any other lock (`ownersLockCte` takes ids; `lockOwnersAndPhotoName(tx, [ownerId, userId], name)`, true only when all were locked). `deleteUserAndFileRows` locks its set alone, then deletes files and pending rows in one statement under the locks that re-reads the owner set; an unlocked owner deletes nothing and `deleteAccount` relocks (3 attempts). `lockCutoutRows` has its EXPLAIN pin.
**Consequence:** statement counts are unchanged (the deletion still sends three). A grantee save beside the uploader's deletion now takes turns with it, whichever goes first. No writer since #40 gives a garment another account's photo, so the retry guards legacy-shaped rows only; migrating those rows to their garment's owner would retire the cross-account set (not done: it changes what a deletion removes).

## 2026-11-13 — The API's photo and link import: multipart documented, not validated; the import saves at once (#192c)

**Why:** a `body` schema on a multipart route makes Fastify validate the unparsed body (null), and the parts must be read only after the garment is judged; the page's link import answers a form a person reviews, which a client has no use for; and @fastify/swagger marks every body required (#546).
**Decision:** photo routes declare `multipartBody` (spec only, `scripts/api-spec.ts`'s `transform`); a body schema admitting null is `required: false` (`markOptionalBodies`). `POST /garments/link-imports` saves at once through `saveGarmentFromLink` (`link-import/save.ts`, moved from MCP's tool, which wraps it) under the page's one `LINK_IMPORT_LIMIT` checker, now built in `webPlugin`. The add sheet's upload and the photo choice are `webOnly` (`FORM_STAGING`): create, then `PUT .../photo`. Photo writes answer `{ cutoutStatus }` (`swapPhoto` returns it); the mask save answers the photo's new URLs.
**Consequence:** #192 has no pending line left. The import pins 11 statements (no twin saves); the rest equal their page twins. The API's import answers no lookalikes (MCP's does, after reading the garment back). `FORM_STAGING` extends owner decision 9's web-only list: owner to confirm.

## 2026-11-13 — The sync columns and the strict sync triggers (#196a-2)

**Why:** plan 2026-11-12-json-api.md §7 needs a per-owner revision cursor, tombstones and offline creates' client ids before the area endpoints; #196a-1 made every synced writer owner-first, so the revision bump can live in triggers without new waits.
**Decision:** 0051 adds `user.revision`/`sync_floor`/`week_template_revision`, `revision` + `updated_at` (default now(): the migration's instant, no rewrite) + `(owner, revision)` per root, `client_id` (unique per owner, roots only: a child table such as trip*item gets one only together with a tombstone trigger, which nothing needs yet) and `sync_tombstone`; 0052 (hand-written) the triggers, which replace the test-only guard and raise on an unlocked write. The cache is `closet.revision*<id>`(the plan's`.<id>`is not a valid GUC name). A tombstoned client id is refused in the trigger (SQLSTATE`CL410`, a 410 `gone`), whose fresh snapshot sees a tombstone committed during the lock wait. Both migrations set `lock_timeout`5 s. Inspiration stays unsynced.
**Consequence:** **merges only after #196a-1 is deployed**; a rollback two releases back onto this schema is unsupported. Only Wore today stores a client id so far (the outbox's); the API's garment create still only logs its own (#563). The outbox takes a 410 for saved. The export leaves`revision`and`client_id` out. Statement counts are unchanged.

## 2026-11-13 — The API's outfits and wears: wears keyed by day, rename without rows (#193a)

**Why:** the page's Wore today is one toggle (`worn=1|0`, the day optional), and the outfit form's save replaces every row, so a twin shaped like either would make a client resend an outfit's rows (which the read drops when empty) to rename it, and guess today.
**Decision:** a wear is `PUT`/`DELETE /garments/{id}/wears/{day}` (set-state, `{ day, worn, changed }`); washes `POST .../washes` and laundry `POST /garments/washes` take a required `day`; the window is the queued taps' (`dayOutsideWindow`: a 409 without `X-Closet-Outcome`, the outbox's header). Wear, wash and away go through `wears/wear-actions.ts`, which the page routes now call too. `updateOutfit` takes an `OutfitEdit` whose absent `slots` leave the rows and trips alone. `POST /outfits` answers a reused set 200 `alreadySaved`, a new one 201. Muse's three reactions are one `POST /outfits/{id}/reactions`.
**Consequence:** every route costs its page twin's statements, but a rename: two fewer (`api-statements.spec.ts`). The wear's undo has no matrix case (the shared fixture must stay unworn), so a named test covers it (coverage EXEMPT). Still `pending: '#193'`: Today's Wear this, Styling, ideas, inspiration, the calendar, the week plan, selfies.

## 2026-11-13 — The outbound fetcher dials the checked address itself (#496a)

**Why:** HTTP/2 (#496, plan `docs/plans/2026-11-13-http2-outbound.md`) needs one TLS socket whose ALPN result picks the protocol; `https.request` dials for itself and cannot hand an h2 session its socket. Its pinned `lookup` was also a second, indirect path to the address.
**Decision:** `dial()` (`src/web/security/outbound-dial.ts`) is the one way a connection opens: `net.connect`/`tls.connect` to the checked IP literal, `servername` the URL's name, `rejectUnauthorized: true`, an abort listener (tls.connect takes no signal) and an error listener from creation. `http.request` runs on it through `createConnection` with no agent, Host set from the URL. ALPN offers `http/1.1` alone: a server offered h2 could pick it before the h2 transport exists. Responses become a transport-neutral `Answer`, read by the one copy of the refusal rules. `tls.ca` is a specs-only option (`OutboundStandIn`); guards.conf confines tls, https, http2 and net's connect.
**Consequence:** the pinned lookup is gone; a TLS error is `network` with its code logged. 496b adds `h2` to ALPN and its transport beside `sendHttp1`, and moves http2's guard to that file.

## 2026-11-13 — The API's calendar and week plan: entries by id, a range not pages, batches deleted (#193b)

**Why:** the page's `POST /calendar` both plans and (with `replace`) changes an entry, its worn pill is a toggle, Wear this wears today only, and the plan's `/week-plans/{weekStart}` (plan section 6) names no batch while Undo works on one; a client offline for days must name the day it tapped.
**Decision:** `/calendar-entries` is a range read (`{ from, to, data }`, at most `MAX_CALENDAR_DAYS`, never paged) plus `POST` (201, or 200 with the existing entry's id: `scheduleOutfit` now reads it in its check), `PUT .../{id}/outfit` (the entry by id: `EntryTarget.day` optional), `PUT .../{id}/worn` (set-state) and `DELETE`. Wear this is `POST /outfit-wears` with a `day` in the window (`wearIdea` takes it). The week plan is `POST /week-plans` (200 always, `weekPlanId` only when a batch was made; `planMyWeekNow` is the page's, MCP's and the API's one caller of `planMyWeek`), Undo `DELETE /week-plans/{id}`, the template `GET`/`PUT /week-template` (`{ days }`, Sunday first). A page write of two shapes takes a list of twins (`Twin`, `operations.ts`).
**Consequence:** every route costs its page twin's statements (`api-statements.spec.ts`). Still `pending: '#193'`: Styling, ideas, inspiration, selfies (193c).

## 2026-11-13 — The API's trips: ticks per row, the trip form replaced whole, a position cursor (#194a)

**Why:** the page's packing and extras posts are checklists (every shown id, the checked ones), which a client offline would have to rebuild from a stale list; `updateTrip` saves every field the form posts; and the trips' order (upcoming first, by a phase that moves at midnight) is no keyset of their rows.
**Decision:** a tick is one row, set-state: `PUT /trips/{id}/packing/{garmentId}` and `PATCH /trips/{id}/items/{itemId}` with `{ packed }`, through `setPacked`/`setItemsPacked`. `setPacked` also answers `onList` in its one statement, so a garment the list no longer holds is a 404 (the client drops the tick). `PUT /trips/{id}` replaces the form's fields (no merge read, so it costs what the page does). `GET /trips` pages by `offsetCursor`. Adding an outfit or an extra answers `{ added }`, no row id: GET /trips/{id} has them. The destination moves to `pending: '#195'`, with the place search it needs. `refusedBody` moved to `src/web/api/refused-body.ts`.
**Consequence:** every trip route equals its page twin's statements. A client re-reads the trip after adding to it; stored `clientId`s (#196) can answer ids later.

## 2026-11-13 — The outbound fetcher speaks HTTP/2 on the dialed socket; a body counts only whole (#496b)

**Why:** #347's Shopify storefronts 429 HTTP/1.1 and serve h2 (the 2026-11-12 entry's "stay `blocked-by-site` until an HTTP/2 transport" consequence is superseded). Probed on Node 22: a client h2 stream whose session dies mid-body (a GOAWAY then the close, or the close alone) ends quietly, as if complete; nghttp2 holds DATA to a declared content-length except when a RST*STREAM(NO_ERROR) cuts it before END_STREAM.
**Decision:** ALPN offers `h2`, `http/1.1`; `dial()` builds the h2 session itself (`createConnection` to its own socket, the only `http2.connect`), anything else is HTTP/1.1 on that socket. Sessions: `HTTP2_LIMITS` (no push, 16 KB / 100 header pairs, 1 MB memory, few outstanding pings/settings), one per hop, destroyed, never closed or reused. A request that fails before its response destroys its session at once. `wholeBody`: whole is exactly a declared content-length, or with none a stream whose `rstCode` is unset or NO_ERROR (set on the wire's schedule; CANCEL when its session's death closed it); else `network`, codes `H2*\*`. The log names the protocol normalized. #568: net's `Socket`/`Stream`banned beside`connect`.
**Consequence:** a RST(NO_ERROR) before END_STREAM with no content-length still reads as the end: it too closes the stream NO_ERROR, and Node exposes no difference. A server that ends a response and hangs up at once is whole however slow the reader (the PR's first `session.destroyed` check, sampled at the reader's pace, refused it). Node discards a stream's unread bytes when its session dies, so a reader behind by more than its buffers (~100 KB raw, beyond the window) still loses that answer: open question, not fixed here. 496c checks real shops by hand.

## 2026-11-13 — The API's wishlist and capsules: the inbox whole, decisions as events, membership as a set change (#194b)

**Why:** the inbox sorts needs by what every option unlocks, which no page of it knows; the page's decisions are six posts with a `returnTo` and a toast; and the plan's `PUT`/`DELETE /capsules/{id}/members/{garmentId}` is one pair per call, where the one writer (`changeMembership`), the picker and `set_capsule_membership` take a set.
**Decision:** `GET /wishlist` answers the inbox's sections as one resource (no pagination). A pick's decisions are one `POST /garments/{id}/decisions` (`event`, as `/outfits/{id}/reactions`), a need's one `POST /wishlist/needs/{id}/decisions`; Returned and "Bought it" are their own sub-resources. Membership is `PATCH /capsules/{id}/members` and `PATCH /garments/{id}/capsules` with `{ add, remove }`, set-state. "Bought a different one" rides `POST /garments` (`boughtForNeedId`). Goes-with takes `?ownerId=` only to refuse a share (403).
**Consequence:** #194 has no `pending` line. Every route costs its page twin's statements but `GET /capsules/{id}` (−2: no garments, they are `GET /garments?capsuleId=`) and `PUT /capsules/{id}` (−1: the capsule is read only for a refused form). A client re-reads the inbox after a decision.

## 2026-11-13 — The API's ideas, pick, clashes and selfies: Shuffle is a read, a pick goes where it says (#193c)

**Why:** Styling's Save is four writes in one form (a pick, an entry's Change, Include picks' slot write, an edit), its Shuffle a GET of the rows, and the gallery's pick takes a `for=` of a day, a trip or an entry to replace; a twin shaped like either page would carry its form state into the contract.
**Decision:** `GET /ideas` is ideasFor's statement with `with` (any closet garments locked: "Style this" and Shuffle's locked rows, read in the same statement, `ideasWith`) and an opaque cursor carrying the seed and offset; Shuffle is that read with another `seed`. `POST /outfit-picks` (`pickGarments`, shared with `pickTo` and `pick_outfit`) saves, or plans with `plan`; a pick's other destinations are their resources' writes with the idea's `garmentIds`: an entry's Change `PUT /calendar-entries/{id}/outfit`, a trip `POST /trips/{id}/outfits` (#194a), both refusing neither-or-both alike (`outfitOrGarments`). Clashes are `PUT`/`DELETE /garments/{id}/clashes/{otherId}`; selfies `PUT /calendar-entries/{id}/selfie` (multipart) and `DELETE /selfies/{id}`; the feedback `POST /weather/feedback`, which exists only with WEATHER_ENABLED (`scripts/api-spec.ts` documents every feature on).
**Consequence:** `POST /styling` twins five operations, the gallery's pick three; Styling's Save of an edit is the outfit's PATCH. `GET /ideas?with=` costs one statement fewer than the page's `?with=`. No API route serves a selfie's bytes yet: a native client sees `selfieId`, not the photo (follow-up). `/calendar-entries?to=` alone is the week up to it (#570).

## 2026-11-13 — Specs hold under the shifted clock: a fixed TLS window, a refused upload stores nothing

**Why:** the publisher's check at 471f4b8 failed clock-db-30d/365d: `selfSignedCertificate` dated its window from `Date.now()`, which the shift moves while OpenSSL checks the real clock ("not yet valid"); and `inspiration.spec.ts`'s reconciliation found an orphan another test left: a 413'd upload's photo, stored after the response (the parser reports the `fileSize` cut once the stream ends, after a JPEG decoded), with a real-clock mtime the shifted cutoff called old.
**Decision:** the fixture's validity is a constant (2000-01-01 to RFC 5280's 99991231235959Z), never from `Date`; `Photos.storeUploadParts` awaits a started pipeline when the body is refused and deletes its bytes before rethrowing. Nothing went into `clock_shift.conf`: both causes could move.
**Consequence:** every multipart route (garment photos, looks, selfies) stops leaking refused uploads to reconciliation; a fixture a real-clock validator reads is never dated from the JS clock.

## 2026-11-13 — A trip outfit is worn today by its own copy, not its outfit (#573)

**Why:** `tripModel.wornToday` was keyed by outfit id, so an outfit on several trip days (or also on "Any day") showed every copy "Worn" once today's was worn, on the page and as the API's `wornTodayEntryId`. A calendar entry is per (owner, day, outfit) and carries no trip outfit, so the copy is derived.
**Decision:** `readTrip` keys the map by the trip outfit's id, and only for a copy `wearableToday` (today's or "Any day"); the page and `toTripOutfit` look up `outfit.id`.
**Consequence:** a copy of another day is never worn. An "Any day" copy of an outfit also on today still shares today's entry (one entry per outfit per day), so both show worn.

## 2026-11-13 — The API's saved looks: `/looks`, the photo's bytes behind the token, the share target web-only (#193d)

**Why:** a look's photo is private (`sendPrivatePhoto`), served by a page route that reads the session cookie, which no token request carries; the page's pieces are one autosave per piece while MCP sets the whole list; and the share target is the installed web app's worker answering Android's post.
**Decision:** the resource is `/looks` (Inspiration's looks), owner-only, every route its page twin's writer. The photo's bytes get their own operation, `GET /api/v1/look-photos/{fileName}?variant=` (`servePrivatePhoto`, a problem 404 for anyone else), and a look's `photo` names those URLs (`apiInspirationPhotoUrl`). Pieces are `POST`, `PUT`/`DELETE .../pieces/{position}` and `PUT .../pieces` (`setInspirationPieces`, set_inspiration_pieces' twin). A piece write on a removed position is the page's 404; a stale position in `POST .../outfits` is `saveRecreation`'s 409. The paste's budget is one checker for both doors (`inspirationLinkLimit`). The share target stays web-only. No empty look: the table's check wants a photo or a link.
**Consequence:** #193 has no `pending` line. Every look route costs its page twin's statements. `servePrivatePhoto` is where a selfie's bytes route would go too.

## 2026-11-13 — The API's photo bytes count on their own budget, `API_PHOTO_LIMIT`

**Why:** a client paints a page of 50 thumbnails with one `GET /api/v1/look-photos/*` each; on `API_LIMIT`'s 120 a minute per token that 429s its own JSON calls. An exemption would leave the bytes uncounted.
**Decision:** a route marked `config: { apiPhotoBytes: true }` counts on `API_PHOTO_LIMIT` (600 a minute per token: a 50-item page twice a minute with headroom, and immutable bytes mean a caching client stays far below), picked by the API plugin's preHandler, never a path regex. Neither budget counts a 401. The refused photo's 404 is `no-store`, as the page's.
**Consequence:** `servePrivatePhoto` plus this flag is the one way an API route serves private image bytes; #579 (selfies) reuses both.

## 2026-11-13 — The API's selfie bytes are addressed by file name, not selfie id (#579)

**Why:** replacing a selfie keeps its id but stores another photo, so an id-addressed URL served as immutable would hand a caching client the old bytes.
**Decision:** `GET /api/v1/selfie-photos/{fileName}?variant=thumb&v=` (`servePrivatePhoto`, `apiPhotoBytes`), owner-only; a stranger, a grantee and a replaced or removed selfie get the same problem 404. A calendar entry carries `selfiePhoto { version, originalUrl, thumbUrl }` beside `selfieId`, so a client never builds the URL. The look and selfie byte routes share their schemas in `src/web/api/private-photo-bytes.ts`.
**Consequence:** a new private image over the API is addressed by its stored file name, read from the resource, never by its row id.

## 2026-11-13 — The API's Today and weather: one day shape for MCP and the API, the weather budgets shared with the page (#195a)

**Why:** a native client needs Today, the forecast, the settings, the place search and a trip's destination; MCP's tools already map a forecast day and a typical day (`dayWeather`), and the page's `WEATHER_SEARCH_LIMIT`/`WEATHER_LOCATION_LIMIT` were route configs, which count per route: an API route with the same config would be a second budget for the same Open-Meteo calls (`weather.spec.ts`: "Home counts on its own" stays true of the page).
**Decision:** `GET /today` (`todayFor` with the page's `needs`; its ideas row carries GET /ideas' cursor, Refresh's twin), `GET /weather?from=&to=&occasion=` (the calendar's week defaults, at most `MAX_SUMMARY_DAYS`), `GET /weather/places` (a failed search is a 503 `busy`, not the page's 200 message), `PUT`/`DELETE /weather/home` and `/here`, `PUT /weather/unit`, `DELETE /weather/offset`, `GET /trips/{id}/weather`, `PUT /trips/{id}/destination`; the weather's exist only with WEATHER_ENABLED. The day mappers moved to `src/web/weather/weather-resource.ts`, read by both. The weather's budgets are ONE checker per page route and its API twin (`weatherLimits`: search, home, here, destination; `createWeatherLimits`, built in `webPlugin`, as `inspirationLinkLimit`), keyed by the device token's user or the session's. Each page route keeps its own budget, so a page-only user's bounds and the audit's pacing are unchanged; a trip page's search stays its own route config.
**Consequence:** #195's pending lines are only insights, sizes, the style profile and sharing (#588, #589). Each twin costs its page's statements. A user's two doors together get the page's bound, not double (`api-weather.spec.ts` spends one budget on the page and finds it spent on the API, and the reverse). The checkers log through the Web logger (`enforceLimit`), not RateLimit.

## 2026-11-13 — The API's querystring is closed (#577)

**Why:** a misspelled filter (`?categroy=`) was ignored and answered the unfiltered list; Fastify's ajv also runs `removeAdditional: true`, so `additionalProperties: false` alone would have stripped the key, not refused it.
**Decision:** one place, `validator.ts`: `jsonApiValidator` closes every `/api/v1` querystring schema and compiles it with `removeAdditional: false`; `declareQuerystring` (an apiPlugin onRoute hook) gives a route with none an empty one. A stray parameter is a 400 `validation` with `errors[].path` `querystring/<name>` (`validationFailures` reads ajv's `additionalProperty`). Pages stay lenient. No route needed a new declaration.
**Consequence:** a route added later is strict without work; a parameter it accepts (`ownerId`, `v`) must be declared in its schema.

## 2026-11-13 — The API's style profile, outfit rules and shared wardrobes; sharing admin stays web-only (#195c)

**Why:** the style page's three writes needed twins, and a native client needs the wardrobes shared with it to address `?ownerId=`. An invite link is a bearer capability to a wardrobe (handing one out is handing out a credential; accepting spends it), and the outbound and pending lists carry invite tokens and grantees' emails.
**Decision:** `GET`/`PUT /style-profile` (set-state, a closed body), `POST /outfit-rules` (structured sides, never the page's `garment:<id>` spelling), `DELETE /outfit-rules/{id}`, each its page twin's writer; `GET /shared-wardrobes` maps `grantorFirstName` only, never `grantorName` (it falls back to the email). Invite, accept, decline and remove stay `SHARING_ADMIN`; change permission has no page action to twin.
**Consequence:** a rule the owner holds already (a never-rule's mirror included) is 200 `added: false` on the API where the page answers 400 "You have this rule already": a retry or a second device is not a mistake to show, as the trip items' idempotency (decided here, deliberately divergent). No API answer carries an email.

## 2026-11-13 — An API body schema that closes itself refuses extras (#195c)

**Why:** a PUT that replaces the style profile whole must not silently drop a misspelled key, and ajv's `removeAdditional` strips keys inside an `anyOf` while trying branches, so a rule side `{ color, pattern }` could match after mutation.
**Decision:** `jsonApiValidator` compiles bodies with `removeAdditional: false` too. A schema with `additionalProperties: false` (the style profile's, a rule and its sides) is a 400 naming `body/<key>`; open schemas, every other route's, are unaffected.
**Consequence:** closing an existing route's body is a contract change for its clients: do it with its own decision, not in passing.

## 2026-11-13 — The API's insights, recap and sizes: data where the pages fall back, centimetres on the wire (#588)

**Why:** a native client needs insights, the year in review and Profile › Sizes; the pages treat `?unworn=`/`?year=` as navigation state (anything falls back) and the measurements form posts strings in the unit shown, keeping a stored length posted as shown (`readMeasurementsForm`).
**Decision:** `GET /insights?unwornDays=` and `GET /insights/recap?year=` (`readInsights`; `readRecap`, now the page's too), owner-only like the pages, so no `ownerId`; an unknown window, or a year after this one, is a 400. `GET /sizes`, `PUT /sizes/measurements` (every length in cm, replaced whole, rounded to the column's two decimals), `PUT /sizes/unit`, `GET /sizes/brands[?brand=]` (the hint), `POST`/`PUT`/`DELETE /sizes/brands[/{id}]` (`readBrandSizeForm`; a brand noted already is a 400 under `body/brand`, as the form). The recap's "Save image" is drawn on the device: web-only, in the plan's list.
**Consequence:** every twin costs its page's statements but `PUT /sizes/measurements`, one fewer (no stored lengths to keep). Measurements never reach a share on any surface. #195 has no pending line left.

## 2026-11-13 — No 409 for an API garment clientId on "different content" (#563)

**Why:** a garment has no natural key, so a repeated `clientId` is always a retry of its create, and a retry after the client's own edit legitimately differs.
**Decision:** `POST /garments` answers the first row, 200, for any repeat of the id (a deleted one's is 410); content is never compared. A need the create settled is resolved only after the insert proves it new (`createGarmentOnce`), so its retry is not refused with the need's 404.
**Consequence:** the id alone identifies the create; a client reusing one for another garment gets the first garment back.

## 2026-11-13 — 0051 gets its lock_timeout in place, under the migration-contract label (#601)

**Why:** 0051's ~30 `ALTER TABLE`s on root tables ran before 0052's `SET LOCAL lock_timeout`, so behind a long reader (a backup's `pg_dump`) the boot could wait without limit instead of failing and retrying. A new migration cannot help: the timeout must be in force while 0051 runs.
**Decision:** edit 0051 (a leading `SET LOCAL lock_timeout = '5s'`) before production ever ran it (last ship 96b3ebc predates #566), under the `migration-contract` label. No schema changes; a database that already applied 0051 (dev, worktrees) is unaffected since Drizzle never re-checks hashes.
**Consequence:** once a migration has shipped to production this hatch is closed; fix forward then.

## 2026-11-13 — A migration that locks a table must start with lock_timeout (#603)

**Decision:** `src/db/migration-lock-timeout.spec.ts` (unit tier, reads `drizzle/*.sql`) fails any file from 0051 on with `ALTER TABLE`, trigger, `DROP`, `TRUNCATE` or non-concurrent `CREATE INDEX` whose first statement is not `SET LOCAL lock_timeout`; 0000-0050 are exempt by number.
**Consequence:** 0051 shipped without one and only review caught it (#601); a new migration now fails fast, naming file and fix.

## 2026-11-13 — The lock_timeout rule is unconditional (#610)

**Decision:** every migration from 0051 on starts with a positive `SET LOCAL lock_timeout`, not only those with a locking statement (#603's list). A statement list cannot be complete: `ALTER INDEX`, `REINDEX`, `LOCK TABLE`, policies and FK references in `CREATE TABLE` all lock, and a miss is silent.

## 2026-11-13 — createGarmentOnce's settle runs on its transaction (#615)

Why: `settle` resolved the Muse need through `postedDestination(db, ...)` on the pool while the insert's transaction held a connection and the owner lock: two connections for one create, and a pool at its limit could deadlock the request on itself.
Decision: `settle(tx)` receives the transaction; `postedDestination`, `resolveNeed`, `resolveOrderItem` and `findPendingOrderItem` take `Queryable`. No other `db.transaction` callback in `src/` reaches the pool (audited).
Consequence: no per-app pool size exists in the harness (`POOL_MAX` is a constant), so the proof is the type (a pool-typed closure no longer compiles) plus the retry and need specs in api-wishlist.

## 2026-11-13 — The feed's garment carries its stored fields only (#607)

**Why:** the page's garment embeds `worn`, `wornSinceWash`, `lastWorn`, `cost`, `costPerWear` and `capsules`, read from wears and capsules. A wear or a capsule rename moves only its own row's revision, so a synced garment would hold them stale; touching the garment from every wear needs a migration and resends a garment per wear.
**Decision:** `GET /changes` carries `SyncedGarment` (`garment-resource.ts`): the stored fields, the owner's stored care (`washAfterWears`, `lastWashedOn`, `away`, `awayNote`) and repair log (a child that touches the garment), nothing derived. The wears and capsules (with `garmentIds`) are resources of their own; the client derives the rest.
**Consequence:** the feed's garment differs from `GET /garments/{id}`'s; the derived rules (`src/wardrobe/insights.ts`, the wash rules) are the client's to mirror.

## 2026-11-13 — The changes cursor: a keyset position per wardrobe (#607)

**Why:** one transaction is one revision (a bulk edit, the #196a backfill's every row at 0), so `{ ownerId: revision }` cannot end a page inside a revision; an inclusive end resends a revision-0 wardrobe forever; a full sync paging below a raised floor would 410 forever.
**Decision:** opaque base64url JSON `{ v: 1, c, w: { <owner>: [revision, kind, table, id, seq, passFloor] } }` (`src/web/sync/cursor.ts`): the total order `(revision, kind, resource COLLATE "C", id, tombstone id)`, an exclusive end (kind 2) at the snapshot's `user.revision`, the floor the pass began at (expired only if the floor rose past both), and `c`, the registered resources' bitmask: a cursor from before a resource joined the feed is a 410 rather than missing that resource's older rows.
**Consequence:** #608 registering a resource expires every cursor once (one full sync per device); a malformed cursor is a 400 like `readIdCursor`'s.
A full sync is marked: every page of one begun without a cursor carries `snapshot: { wardrobes }` (the cursor's `s: 1` holds it to the last page), and after it the client drops what was not re-sent, since a cursorless read can send neither pruned deletions nor revoked shares.

## 2026-11-13 — Sync tombstones are pruned nightly; the cursor names its user (#609, #617)

Why: tombstones grow forever; a cursor replayed by another account (a device switching users) had its positions trusted, reading the caller's wardrobe as a delta without `snapshot`.
Decision: `pruneSyncTombstones` (`src/maintenance/sync-prune.ts`, nightly `sync_prune`) deletes client-id-less tombstones past 90 days by Postgres `now()` and raises `sync_floor` in one statement per 1000, owners locked in id order (`ownersLockSql`): a page's snapshot sees both or neither. The cursor carries `u`, the user it was answered to; any other presenter, or a cursor without `u`, is a 410 `cursor_expired`, not a 400.
Consequence: a device offline over 90 days, or one that switched accounts, syncs in full once; every cursor answered before this deploy expires once. `u` is optional in `v: 1`, so no version bump.

## 2026-11-13 — Shared integration workers keep built-in prototypes clean (#620)

Why: `GET /api/v1/changes` 500'd in full-suite runs (`Cannot read properties of undefined (reading 'replace')`, ajv `safeStringify` under `required`). drizzle-kit/api assigns `Array.prototype.random` and six `String.prototype` helpers, enumerable, at import (`schema-drift.ts`, loaded by the two migration specs); fast-json-stringify's `cloneOriginSchema` copies inherited keys with `for...in`, rfdc then turned the extra key into a hole in each `required` array, and ajv's codegen threw on it. Only a worker that ran a migration spec before a feed request hit it.
Decision: `schema-drift.ts` makes them non-enumerable right after the import (`hidePrototypeExtensions`, `test/support/prototype-hygiene.ts`; drizzle-kit still calls them); `shared-worker-setup.ts` fails any integration file that leaves an enumerable key on Object, Array or String's prototype, naming it. No drizzle-kit patch: it would drop on every bump.
Consequence: production is unaffected (drizzle-kit is a devDependency, omitted from the image, and `src/` never imports it). A new polluting import fails the file that loads it, not a random later spec.

## 2026-11-13 — 0.1 is driven by the pre-0.1 audit's epic (#631)

Why: before a first release tag the owner wanted every core job working and everything beautiful, checked by evidence rather than feature lists: seven reviewers (journeys driven in the real app at 390 px, security, performance, quality, errors, portability, UI/UX) plus six gap reviews, P0–P2 findings adversarially verified (`docs/reports/2026-11-13-pre-0.1-audit.md`).
Decision: the 141 surviving findings became 103 issues under the pinned epic #631 and milestone `0.1`, one issue per fix (shared root causes merged, polish batched per area), ordered P1s, journey blockers, UX, ops, security, perf, structure, polish; 9 product/legal/policy questions are `agent-blocked` until the owner answers (#637 #638 #639 #655 #670 #680 #681 #695 #725).
Consequence: the work loop's lane order is #631's checklist; the 0.1 tag waits on the release-identity decision (#637), since 2026-10-13 retired semver tags.

## 2026-11-13 — Stdout is the only default log sink; LOG_FILE is opt-in and async (#632)

Why: every log line was a synchronous write to `DATA_PATH/app.log`, and production's DATA_PATH is an NFS mount over Wi-Fi: a link stall blocked the event loop (`/health/live`, the timers, DB-only pages), a full share raised an `error` nothing listened to, and the file sat where `/file/**` serves from, unrotated, in every photo backup. Loki already reads stdout.
Decision: `createLogger` writes stdout only. `LOG_FILE` (unset by default) adds JSON lines to a file through an async pino destination whose `error` is reported to stdout once, after which the file is dropped and stdout continues. A `LOG_FILE` under `DATA_PATH` (both resolved) is a `ConfigError` naming the key. The harness's `appLog` option is gone; specs read `t.logs`.
Consequence: lines still buffered at a crash are lost from the opt-in file (stdout stays synchronous). The file is never rotated (out of scope). `PhotoStorage.list` and the `/file` guards no longer name `app.log`; the name stays only as a refused-name fixture in specs.

## 2026-11-13 — The README quick start is executed by the image smoke, and PWA_ENABLED needs an https SITE_URL at config time

**Why:** README's compose shipped `PWA_ENABLED: 'true'` without `SITE_URL`, so the default `http://localhost:3000` became the VAPID subject and the boot died in web-push with a message that never named `SITE_URL`; nothing ran the example, so it rotted (#633).
**Decision:** `loadConfig`'s cross-checks refuse `PWA_ENABLED` with a non-https `SITE_URL`, naming the key and never the value (the subject is always `SITE_URL`, so https is the only form it can take; mailto is not reachable). The quick start defaults the PWA off with a commented HTTPS block, mounts `closet_models`, and uses `postgres:18-alpine`. `scripts/smoke-image.sh` extracts the yaml fence after `<!-- smoke:quickstart -->`, substitutes only image, the two placeholders and the host port, boots it with docker compose, and recreates the container to prove the models volume survives.
**Consequence:** edit the README block and the smoke follows; keep the marker and the `<secret>`/`<password>` placeholders, or the smoke fails. The sender still checks the VAPID keypair's shape.

## 2026-11-13 — Touch sizing lives at the theme token (#636)

Why: every field was under 16 px (iOS zoomed the installed app into it and left it side-scrollable; the `@supports (-webkit-overflow-scrolling: touch)` guard died with iOS 13) and controls were daisyUI's desktop scale (btn-sm 32 px, btn-xs 24), patched per call site with 13 `min-h-11 fine:min-h-8`.
Decision: one `@media (pointer: coarse)` block in `views/assets/main.css`: `--size-field` 0.275rem (default btn/input/select/tab 44 px), text fields `max(16px, 1em)`, small fields at default height, menu rows 44 px; btn-sm/-xs, tabs, checkboxes, radios, toggles, `.link` and control badges keep their look and gain a transparent 44 px pseudo-element (components layer, so a site's utilities win). The calendar row's × moved into its Change menu. `test/support/touch-targets.ts` holds both rules in the trips scenario (390 px, `hasTouch`).
Consequence: no call site sizes for touch; a text link that truncates puts `truncate` on an inner span (its own overflow clips the hit area); a stretched link on a btn-sm adds `static`. A fine pointer keeps daisyUI's scale.

## 2026-11-13 — One channel for failed htmx requests (#642)

Why: htmx swaps no 4xx/5xx, so a refused tap (a deleted garment's 404, the owner lock's 503, a 429) showed nothing; routes answered 200-with-error one by one.
Decision: the root error handler decides by request kind: a fragment request gets its status, no body and `HX-Trigger` `closet:request-failed` `{ message, requestId }` (i18n, never the error's text; the 500 a fixed line); a navigation or boosted tap the error page. `public/js/request-failures.js` swaps a boosted error page that is ours (`X-Request-ID`), toasts the trigger, a foreign error answer and `htmx:timeout` (`HTMX_CONFIG.timeout` = `REPLAY_TIMEOUT_MS`); a queueable form's timeout is queued by the outbox instead. Not `responseHandling`: its rules see only the status, not `boosted`, and swapping every 4xx would empty a fragment target with the bodiless answer.
Consequence: a route throws to refuse an htmx request; the link photo choice's 200-with-error is gone, the registration's inline validation stays 200 (a message is its answer, not a failure). The 404 handler's message no longer echoes the URL.

## 2026-11-13 — An outfit's origin, and one list rule for Saved and the pickers (#659)

**Why:** every list was "all the owner's outfits", so after a few weeks of Plan my week and Wear this, curated outfits sat under dozens of machine-named one-offs in Saved, the calendar's plan page and a trip's add page; the calendar's x also left the planner's outfit behind.
**Decision:** `outfit.origin` (`person`, `agent`, `idea`, `planner`; `src/wardrobe/outfit-origin.ts`), required by `createOutfit`/`pickIdea`. A reuse only raises it (`adoptOutfit`), any edit makes it `person`. `keptOutfit()` (`person`, `agent`) is the one predicate, read only through `savedOutfitsSql(owner, list)` and the API's `show`; the rest sit behind "Worn and planned" (`?show=one-offs`, lenient). `deleteEntry` applies Undo's rule. Migration 0053 moves only provable rows (proposals to `agent`; unadopted, untouched planner outfits to `planner`) under the owners' locks; everything else stays `person`.
**Consequence:** older one-offs (Wear this, planner outfits whose entries were already removed) stay on Saved; a no-op save of a planner outfit before 0053 backfills `planner`. A synced copy without `origin` is `person`. Not pruned: an idea one-off whose entry is removed, a planner outfit whose entry the person took over; both stay under "Worn and planned".

## 2026-11-13 — The error page names what the person can do, by status class (#644)

**Why:** upstream's debug view (Path, Time, a lone Return to Home in `p-20`) made a deleted garment look like a crash with no way back.
**Decision:** `ErrorPage` (`src/web/error-page.tsx`) classes the status (missing, refused, retry, rejected, failed): a human h1, Back plus the section's home link, Try again only for the retry class on a plain GET with nothing secret in its URL, the request id on a 5xx only. Strings are `errorPage.*`; the refusal sentences stay `refusal.*`.
**Consequence:** a new status that needs its own shape is a new `ErrorClass`; the h1 is no longer "Error NNN", so specs find the page by its title.

## 2026-11-13 — Limb targets stop at 3 above a cold snap; a layer is judged on its own too (#645)

Why: legs and feet asked 4-5 below about 8 °C, which only heavy denim and boots reach, so on an ordinary New York January day one pair of jeans and one of boots filled every idea and no office outfit fit; the torso was a plain sum, so a parka over a linen shirt "fit" at 44-61 °F; one limb tolerance let suede boots through at 32 °C.
Decision (`src/weather/match.ts`, pinned by `src/weather/real-days.spec.ts`: four real 2025 Central Park days, ERA5, against the demo closet): `limbTarget` is capped at 3 above `COLD_SNAP` (-10 °C feels-like, 8 of January 2025's 31 days) and at 4 below it, never 5, so ordinary trousers and closed shoes pass an ordinary winter. The cap judges only too-cold: too-warm is judged against the uncapped target (`limbsCeiling`, up to 5), so warmth-5 boots still fit a winter day (review of #743). Legs keep +2 above the target, feet get +1. A layer may be at most one step warmer than the coolest hours' torso target less a tee (too-warm), and at most `LAYER_SPREAD` (3) warmer than the tops under it (too-cold). Every part stays non-negative and additive (scoreFloor). GENERATOR_VERSION 2.
Consequence: thresholds came from the real days, not from tuning; a new real-world complaint gets a row in real-days.spec.ts first. Which fitting layer is chosen (#646), workout (#647) and rain (#648) are untouched.

## 2026-11-13 — The re-plan judges the limb ceiling on fresh needs, not a stored column

**Why:** #743 capped `limbs` and added `limbsCeiling` (the too-warm bound); `week_plan_entry` stores only the capped target, so equal stored targets hid warmth-5 boots turning feet-too-warm (#746).
**Decision:** `replanWeek` re-runs `assessOutfit` with the fresh needs for an entry whose targets held, and treats a legs/feet too-warm problem as a change (kept, or swapped for a better idea, saying "warmer"). No schema change.
**Consequence:** a near miss planned with that problem is re-judged each morning (pure, no extra statement); it is swapped only for a strictly better idea.

## 2026-11-13 — The layer is drawn by rotation per base, not by one global preference (#646)

**Why:** `bestIdea` tried layers most rested first, the same order for every base, and took the first that scored 0: one layer (the parka unworn since winter, or the denim jacket on a never-worn closet) on 12 of 12 ideas.
**Decision:** layers are tried in `rotationOrder` (`src/wardrobe/generator.ts`): a lazy weighted draw without replacement by `rotationWeight`, keyed by the seed and the base's places (`placeKeyer`: each garment's position in its role, never its id, so `seed --reset`'s new ids draw the same; `seed.spec.ts` caught it), which the repairer's mends now share. Among the layers tied best each wins as often as its weight says; a base is still one idea. The issue's "closeness to the layer's target" tier was dropped: a hard closeness filter left one layer per warmth class (Down Sweater on 10 of 12 April ideas on the demo closet), the monoculture again. GENERATOR_VERSION 3.
**Consequence:** a base that fits bare never draws a sequence; one that needs a layer judges, on average, more layers before the first fit (no fixed order happens to put a broadly fitting one first), so a closet with many layers costs more per draw.

## 2026-11-13 — The planned limb ceiling is stored; the re-plan flags only a newly too-warm outfit

**Why:** #749 re-judged every entry's legs and feet on today's needs, so a near miss planned already too warm was re-judged each morning and could be swapped with a false "turned warmer" push (#750, #751). The planning-time ceiling cannot be derived from `limbs`: a stored 3 means a ceiling of 3, 4 or 5.
**Decision:** `week_plan_entry.limbs_ceiling` (nullable smallint, migration 0054) keeps it; `replanWeek` counts legs/feet too-warm only when the ceiling now is below the stored one (and the outfit is too warm now), so the cause is always a fallen ceiling ("warmer"). Null (older rows) is never judged on limbs; a kept or swapped entry records the new ceiling. Supersedes the interim rule above (no stored column).
**Consequence:** a new stored target goes in `PlannedNeeds`, the table and `needsColumns` together.

## 2026-11-13 — Everyday types are never drawn; "no type applies" is the type `other` (#685)

**Why:** the demo's socks could not be typed (no honest choice among the accessories), so "1 garment needs details" never cleared; a real closet's socks, underwear, swimwear and sleepwear were stuck the same way.
**Decision:** `socks`, `underwear` (accessories), `swimwear`, `sleepwear` (tops, bottoms, dresses) carry `drawn: false` (`GarmentType`, `isDrawnType`): the generator's `drawableByRole` skips them, so no idea, plan or Shuffle draws one; a locked one still rides along. `sports-top` and `running-shorts` are ordinary drawn types until #647's purpose. "No type applies" is a stored type, `OTHER_TYPE` ("Other", no presets), offered only by the categories whose list cannot be complete (accessories, bags, footwear, outerwear, dresses): no column, and tagging's `needsTags` needed no change. Tops and bottoms always have a closest type (it brings the sleeve and length the weather reads). Migration 0055 widens the four type checks.
**Consequence:** a new undrawn type sets `drawn: false`; a look's piece never takes `other` (`typesOfRole`), and the art draws `other` from the name or category.

## 2026-11-13 — Rain is the umbrella's in the heat or with a rain accessory (#648)

**Why:** rain demanded a water-resistant layer, footwear or accessory, but accessories are never drawn and the demo's only water-resistant shoes are boots, so at 30 °C every rainy idea wore the one rain shell over the one top light enough for it; on 2025-07-14 (Central Park, ERA5) no idea fit at all.
**Decision:** `WeatherNeeds.umbrella` (`src/weather/match.ts`): rain is met outside the outfit when every rain hour's feels-like is above `SHELL_CEILING` (22 °C; the coolest rain hour decides, so a cool morning shower on a warm day still wants a shell), or (`withRainGear`) the owner has a water-resistant hat or cap (`MatchGarment.rainGear`; a watch or belt does not count). `ideasFrom` applies it over its pool and `GET /api/v1/weather` and `get_weather` over `closetRainGear` (the same rule, one query), so `takeUmbrella` agrees across them; `GET /today` and the trip and calendar days judge by the heat alone. Then `assessOutfit` scores nothing for it and the idea lists say "Take the umbrella" once (`adviceChips`); otherwise `needs-water-resistance` stays a scored problem. `rain` keeps meaning rain in the window (the planner's stored targets read it). The API and MCP add `takeUmbrella`; `needsWaterResistance` is now the scored requirement only; the weather resource's `outfit` also carries `rain` (rain likely, however answered). GENERATOR_VERSION 4.
**Consequence:** the week planner gets the heat rule but not the accessory one (its pool is `weekPoolSql`, read in `week-planner.ts`); no water-resistant accessory is drawn into an idea (accessories stay undrawn).

## 2026-11-13 — A workout is dressed in activewear, a purpose of the garment type (#647)

**Why:** a workout was only `formality 1..1`, so "Plan my week" took near misses like a parka, sweatpants and Iron Rangers for a run (0 of 48 ideas fit at 0 °C).
**Decision:** `GarmentType.purpose: 'active'` (running shoes, running shorts, leggings, joggers, sports tops; sweatpants stay lounge wear) is code, not a column: no migration. `OCCASION_HINTS.workout.active` (`ActiveDemand`) makes bottoms and footwear hard rules (the generator's pool and templates, so a closet without them gets no idea and the planner's slot stays empty, never a near miss). The top stays free. Legs and feet lose the cold floor above `COLD_SNAP` (`assessOutfit`; below it the generator keeps bottoms more than two steps under the ask (`legsTooColdForRun`: running shorts) out of a run's draws, so no planner takes them as a near miss, and too warm and #757's ceiling always count), the layer the formality range. Swimwear needed nothing: #685's `drawn: false` already keeps it out of every idea. Callers spread `occasionDemands(occasion)`. GENERATOR_VERSION 5.
**Consequence:** an empty workout says why on every surface, as `activewearGap` (`no-activewear`: the closet has none, set garment types; `none-available`: none clean and at home): the Ideas empty state, `emptyReason` on `GET /api/v1/ideas` and `suggest_outfits`, and the plan banner (which only knows the closet's kinds, `closetKindsSql`, so it says "none available" whenever kinds exist). A new activity occasion sets `active`; a new athletic type sets `purpose`.

## 2026-11-13 — Sign-in returns to its page, through one signInReturnTo (#661)

**Why:** login and registration always landed on Profile, so an invite opened signed out was lost at sign-in and a session that expired mid-task came back to settings.
**Decision:** the page travels as `?returnTo=` then a hidden form field; the gate sets it on every bounce (a GET navigation its own URL, anything else `HX-Current-URL` or the Referer, same-origin only, so a POST-only action is never a target). `signInReturnTo` (`src/web/auth/return-to.ts`) is the one reading: `safeReturnTo`, page targets only by denylist (Fastify cannot match a concrete path against its route table publicly), 2 KB, no repeats, no credential shape; else Today. The invite token rides along rather than in a server-side pending-invite store: the sign-in GETs are `secretPath` and `no-store`, and the worker now refuses to store any `no-store` page (`forbidsStorage`) while still claiming the cache from it.
**Consequence:** a new surface that is not a page (like `/api`, `/mcp`) joins the denylist in `return-to.ts`; sign-in lands on Today, a tab root, which is safe only because the sign-in post drops the session caches first (`session-caches.md`).

## 2026-11-14 — One owner of the closet's rain gear, read only when a day asks (#759)

**Why:** after #648 only the ideas (over their pool, which `?capsule=` narrows) and the weather resource applied `withRainGear`; Today's weather, trip and calendar days judged by the heat alone, so one response could say `needsWaterResistance` and `takeUmbrella` together.
**Decision:** `rainGearFor(db, ownerId, needs)` (`src/web/weather/queries.ts`) is the only reader of the owner's closet-wide gear and reads it only when one of `needs` asks for water resistance (a dry week costs no statement); every surface applies it with `withRainGear`: `ideasFrom`, `needsWithGear` (weather resource, `GET /today`, `get_today`, `get_calendar`, `get_weather`), `tripForecast` (so the trip page, `get_trip` and the API agree) the week planner and its re-plan (`weekRainGear`, `src/web/week-plan/plan.ts`, reads the gear once per run and passes it in as `WeekContext.rainGear`; the pure planner never scans its pool). A trip day's gear is the water-resistant hat or cap on the trip's packing list (`rainGearFor`'s `tripId`, packed or not, whatever its wash or away state, but still in the closet; the trip's ideas pass it too), never the closet at home. Supersedes #648's "Today, trip and calendar judge by heat alone" and "planner gets the heat rule only".
**Consequence:** a rainy day adds one statement on ideas, `GET /today`, `get_today`, `get_calendar`, trips' forecast and the weather reads; a new surface that carries a day's needs calls `rainGearFor` first. A plan or re-plan run whose planned days ask for water resistance reads the gear in one more statement; dry weeks add none. A trip with no gear on its list says a rainy day needs water resistance even when the closet at home has a rain hat.

## 2026-11-13 — A deploy refreshes older-build pages instead of deleting them; each build keeps its own static files (#656)

Why: `servedCopies` deleted every copy stamped before activation (#2/#287: an older build's importmap must not meet this build's precached scripts), so after each merge-to-main deploy the phone showed the offline page where yesterday's wardrobe was.
Decision: older-build copies are kept and served by NetworkFirst's offline fallback with their age (never stale-first); each `WARM_PAGES` first refetches every cached key stamped before `activated-at`, one at a time in cache order, resuming where it stopped (`refreshOlderBuildPages`, `refetchVerdict`). The importmap reason is answered, not waived: each static build keeps its own precache (next entry); an older copy whose build (its `X-Asset-Version`) has no installed precache is deleted on read, as before. A page failing (500) is passed over; only 429/502/503/504 or a thrown fetch stop a refresh, and the warm runs after a walk that asked every key. The update toast's Reload is disabled while the heartbeat says offline. Not deferring activation: a staging cache would be a second session cache, days stale by the tap.
Consequence: a 401 during the refresh still drops the session caches (how a revocation reaches a lost phone; an expired cookie plus a deploy loses the offline copies). The first deploy carrying this still deletes older copies (they name no build). A sync's refetch now stops on 429/502/503/504. In full: `src/web/shell/updates.md`.

## 2026-11-13 — `?v=` is the static set's content id; one Workbox precache per build (#656)

Why: a hand-built per-build store (`assets-v2`, a shared builds record, eviction by last stored) had cross-build bugs in held state in two review rounds (evicting the active build on two deploys before Reload, another build's bytes under a `?v=`, a cross-worker read-modify-write losing the complete flag): the design was wrong, not the patches. Naming precaches by the release could not work either: `APP_VERSION` is set after the image's `npm run build`, and a server-only deploy changes the release but not `sw.js`, so no worker would hold the new `?v=`.
Decision: `?v=` (`BuildInfo.assetVersion`) is, in production, `staticBuildId` of the precache manifest (`src/static-build.ts`), which `scripts/generate-sw.ts` writes into `public/build.json` with the `sw.js` it injects, so the two never disagree; dev and the integration tier keep the release fallback (a lingering build.json). The worker names its precache `closet-precache-<id>`; the manifest is the whole `?v=` set (`/modules/`, `js/errors.js` added; the build fails without them); Workbox's atomic install plus a key check is the completeness guarantee (`installed-at`). A `?v=X` URL is answered from X's precache only, else the network, never stored. Activate keeps its own and the latest other to have activated, drops the rest. `workbox-cli` and `workbox-config.js` are gone (`workbox-build` from the script).
Consequence: a server-only deploy keeps every `?v=` and the precache. The release stays the build's name (health, /about, MCP, Sentry). The precache grows to about 630 KB (the install dialog's bundle among it). The first deploy carrying this finds the old build's pages naming no precache: they are deleted on read once.

## 2026-11-14 — One first-run gate: the closet can be dressed (#666)

**Why:** every page rendered its own empty state with its normal primary action, so a new account's Today, Calendar and Styling led with "Plan my week" and "Include picks" over an empty closet.
**Decision:** `canProduceOutfit(roles)` (`src/wardrobe/properties.ts`: a top and a bottom, or a dress, the generator's base templates) is the one gate. Today, the calendar week and Styling's strips each fold `closetKindsSql` into the statement they already send (`closetCanDress`); no page counts garments itself, and Styling judges the closet, not the capsule shown. Today's first-run path opens Wardrobe's own `AddSheet` in place rather than linking to `/wardrobe?add=`, so the Wardrobe tab root stays byte-stable. A photoless garment draws its role's silhouette (`GarmentSilhouette`, `parts.tsx`); the hanger is the dock's.
**Consequence:** an established Today stays at 3 statements (2 dressed); a first-run Today is 2, as no idea is drawn. A new surface that plans or suggests hides behind `canProduceOutfit` too.

## 2026-11-14 — A bar above the dock that must not cover content is sticky, not fixed (#664)

**Why:** Styling's phone bar grew from Shuffle and Save to the outfit's strip and the fit chips (they wrap, and the strip opens), so a fixed bar's guessed page padding (`pb-40`) could no longer promise the last row stays uncovered.
**Decision:** the aside is `sticky bottom-dock` in the flow after the rows (the page pads only `pb-dock`): it rides on the dock while they scroll and lands below them at their end, whatever its height. The preview's phone strip and desktop stack are one markup; `group-open:` and `lg:` spell the stack twice and must agree (`group-open:` wins on specificity).
**Consequence:** a new bar above the dock whose height varies is sticky in its page's flow; a fixed one (`fixed left-rail bottom-dock`) suits only a bar of known height. `test/styling.spec.ts` holds the geometry at 390 px.

## 2026-11-14 — The bare composer opens on "No garment", Shuffle leads (#665)

**Why:** `freshStates` chose the newest garment per role, by id, over `inCloset`: on a rainy November day it opened on swim trunks and slides and looked like a suggestion, ignoring wash and away state. The page must stay byte-stable (a stale-while-revalidate tab root), so it cannot be seeded by the day or the clean state.
**Decision:** every drawn row opens on "No garment" (newest first stays the strip's order); Shuffle is the primary button while no preview slot holds a garment and Save takes over once one does; the bar's "Nothing chosen yet" hint hides likewise. All three are CSS (`group/bar` + `group-has-[[data-preview-garment]:not([data-preview-garment=''])]`) off `data-preview-garment`, which the server draws, a rows answer redraws and styling.js keeps, so they follow Shuffle and a swipe with no swap of the bar. The fit line already answers nothing without a garment. `?with=`, `?outfit=` and edits open on their garments as before.
**Consequence:** the bare page's bytes still depend on the wardrobe alone. A control whose look follows the composer's choice reads `data-preview-garment`, never markup shape or a render-time flag. Rejected: skipping away or unwashed garments in `freshStates` (needs state that changes by itself).

## 2026-11-14 — A wash and a wear keep their instant on their day (#676)

**Why:** `last_washed_on` is a date, so a tee washed Sunday morning and worn that evening was clean on Monday. `garment_wear.created_at` is the insert (a replay's, a late "Worn?"), not when it was worn.
**Decision:** `garment.washed_at` and `garment_wear.worn_at` (0056, nullable; null for every earlier row) hold the instant only when known and inside the row's day in `APP_TIMEZONE`, one rule for wear, wash and entry worn (`tapInstant` + `instantOnDay`): the posted tap's `at` capped at the server's now; without one, now for a live tap but unknown (null) for a replay (`X-Closet-Queued`: the replay's time is not the tap's); dropped outside the day, never clamped to its edge. The outbox posts `at` on wear, wash and entry records. A same-day wear counts after the wash iff both are known and `worn_at > washed_at`; otherwise the day rule. `markWashed` keeps a known instant against a timeless same-day wash (only a later day replaces it; only rows that move are updated); a day-level wear met again (`setWoreToday`, `detachOutfitWears`) keeps the later known instant.
**Consequence:** bounded limits, accepted: a record queued before the deploy (no `at`), then that day's wear, counts by the day rule (0); a live entry marked at 21:00 for a morning wear after a 09:00 wash counts as after (errs toward dirty); a slow client clock can misorder (only a fast one is capped). Rejected: ignoring a `washed_at` off its day in the rule (needs the time zone in every SQL caller; the one writer cannot produce one).

## 2026-11-14 — A failing page backs off the activation refresh; fonts and `?v=` favicons across builds (#780, #781, #782)

**Why:** `refreshed-at` was written only when no key failed, so one page answering 500 made every `WARM_PAGES` rescan `pages-v2` and refetch it; the per-build precache (#742) stopped matching `/favicon.ico?v=` and answered fonts only from the active build's precache.
**Decision:** a failed key gets a `RefreshBackoff` record beside it (5 min doubling to a day, reset by any other answer or a later activation, whose `activated-at` it carries); `refreshed-at` is JSON `{ at, retryAt }`, written once every key was asked or is backing off, and due again at `retryAt` (`refreshDue`, `page-cache.ts`). The PrecacheRoute strips `v` only outside the versioned roots (`unversionedPrecacheVariants`); `/vendor/fonts/` without `?v=` is answered from the own precache, then the latest-activated other (`answerContentHashed`).
**Consequence:** a failing page is asked at most on its backoff, never per load; a versioned root's `?v=X` still never meets another build's bytes. A new content-hashed path joins `isContentHashed`.

## 2026-11-14 — The keyword is a word-start AND-search, keys resolved from labels (#673)

**Why:** one literal phrase over name, brand and notes found "navy blazer" but not "blazer navy", nothing for "blue shirt" (colour and type are keys) or "jcrew", and a blazer for "tee" through its notes; Muse's `search_garments` inherited it.
**Decision:** every whitespace word must start a word (punctuation folded on both sides) of the name, brand, notes or category, or of a colour's or type's label; labels resolve to keys in TypeScript before the query (`keyword-search.ts`), so the catalog stays their one source. Word-start, not substring: "shirt" must not find T-shirts or sweatshirts. A notes-only match ranks after the rest (`keywordRank`), newest first within each rank, keyset-paged on `(rank, id)`, the rank carried in the cursor (`grid-cursor.ts`; rank 0 is still the bare id, so unranked cursors and cached pages read as before). The first cut read the cursor's rank from the row its id named, unscoped: any wardrobe's garment, so the page answered whether a stranger's private text held the keyword (#784 review, P1). The fold is one fixed punctuation set (`FOLDED_PUNCTUATION`) and `pg_unicode_fast` lowering, never a locale-dependent class. No index or folded column at household size.
**Consequence:** the grid, `GET /api/v1/garments` and `search_garments` share `gridWhere` and `gridOrder` (queries.ts); a new searchable field joins `strongMatch`, and a new sort order still needs its own cursor. A substring inside a word ("ford" for "oxford") no longer matches.

## 2026-11-14 — The filter sheet chips are real inputs; Type shows with the category, by CSS (#674)

**Why:** `Choice` was a `display:none` radio under a badge: no tab stop, no role or state for VoiceOver, no way to clear one value, and Type only after Apply.
**Decision:** `Chips` (`form-field.tsx`, shared with the garment form) is the one chip: radio `input.btn` + `aria-label`, and a "× Clear" radio (value empty) while a value is chosen, so a single choice clears alone and stays a native radio group (a checkbox toggle would change the form semantics and the arrow-key model). Every category type group is rendered and revealed with `group-has-[...:checked]/filter:block`, no script. Guard `@hidden-control` refuses `class="hidden"` on a form control in `src/web`, except the password manager username twin and the share page file input.
**Consequence:** a new built-in category needs a `TYPE_GROUP_REVEAL` entry (the Record type enforces it). The clear chip appears for an applied value only, not one just picked in the open sheet.

## 2026-11-14 — Link import says how much it read: `confidence` (#675)

**Why:** a shop that serves an app shell or redirects to its home page gave `extractProduct` only a marketing headline as `<title>`, and the form opened with it as the garment's name under "Filled in from the page"; Muse could not tell a weak read from a good one.
**Decision:** `extractProduct(html, finalUrl, requestedUrl)` returns `confidence`: `product` (JSON-LD Product, or Open Graph with `og:type` product, a `product:` or `og:price:` tag), `page` (Open Graph alone), `title-only` (a title or nothing). A link that **left the product path** is `title-only` whatever the page says: the requested path was deeper and the final one is the site root or a single-segment locale root (`/en-us/`), or another host's root; any other change (a canonical `/product/123/slug` to `/product/123`, a locale prefix) is not leaving. `title-only` prefills only the link, shows a warning (`LinkImportView.warnings`, `alert-warning`) and fetches no photo (its og:image is the shop's logo). Titles lose a trailing " | Site", " – Site" or " — Site"; brand falls back to `og:site_name`, then the registrable name of the host (a tiny `co`/`com`/... second-level list, no public-suffix dependency), only for `page` and `title-only` reads (a retailer of many brands is never a product's brand); the suffix goes only when it is the site's name, alone or followed by words ("UNIQLO US"), never by position; colour falls back to the address's last path segment and `color`/`colour` query.
**Consequence:** `saveGarmentFromLink`'s notices lead with the warnings, and MCP's `add_garment_from_link` and `suggest_garment` and `POST /api/v1/garments/link-imports` carry `confidence` (null for an image link). MCP and the API answer a title-only read with no `name` as a 422 whose message leads `title-only:` (like the fetch refusals' reasons, a `body/name` error on the API) and save nothing; a name override saves as before.

## 2026-11-14 — The warm names every page with a queueable control (#657)

**Why:** `/trips/:id` and `/laundry` render `data-offline-queue` controls that replay fine, but a warm that never named them left a phone that had not visited them showing the offline page: packing at the airport worked by luck.
**Decision:** `src/offline-writes.ts` holds the one list (`LAUNDRY_PAGE`, the trip page pattern, `isQueueablePage`); `showsQueuedWrite` and `warmList` both read it. The warm names `/laundry` always and the owner's trips whose last day is not before `todayIn(APP_TIMEZONE)` (nearest first, `WARM_TRIP_CAP` 20), right after next week and before the garments, outside the garment and outfit caps (`WARM_PAGE_CAP` grows by 21). One more scalar in the list's one statement.
**Consequence:** `test/integration/offline-warm.spec.ts` fails when a page `showsQueuedWrite` names is neither a tab root, Today, a garment page nor a warmed queueable page, and checks each listed page renders a control. A new queueable page joins the list in `offline-writes.ts`.

## 2026-11-13 — Plan my week answers the week and day it starts on

Why: the calendar shows Sunday to Saturday, the plan covers today and six days, so on a Friday the first planned day was off-screen under a text banner (#683).
Decision: the POST redirects to `?week=<startOfWeek(first planned day)>&planned=<batch>#day-<first>`; banner rows are links (`#day-D` in the shown week, `dayUrl` otherwise) with a `thumb` collage. Nothing planned keeps `/calendar?planned=none`.
Consequence: `plannedWeekUrl(planned, firstDay?)` is the one builder; the banner's garments ride `batchEntriesSql`, still the week's one statement.

## 2026-11-13 — One status region for every write's result (#679)

**Why:** "Wore today", the worn pill, Washed, Mark washed and Wear this dropped focus to `<body>` and announced nothing; `SavedToast` inserted its own `aria-live` container with the page, which screen readers do not reliably read.
**Decision:** `#toast-host` is the one polite region (`role="status"`); htmx writes fill it with `announce()` (`HX-Trigger` `closet:status`, the encoding shared with #642's failures, `src/htmx/trigger.ts`), native posts' landing pages with `SavedToast`'s inert template, both read by `public/js/toast.js`. Toasts carry no role of their own. In-place write buttons keep one id across states (htmx refocuses by id); a vanished control or a landing page sets `autofocus` on where focus goes.
**Consequence:** saved toasts now show at the bottom above the dock, not under the app bar, and need script. `SavedToast`'s props are unchanged. A new in-place queued write needs a stable button id (`expectInPlaceWritesKeepFocus`, in `expectFullPage`); other `hx-post` forms are not yet held to it.

## 2026-11-14 — A trip is dressed in its destination's zone; "today" stays home's (#678)

**Why:** every forecast was asked in `APP_TIMEZONE`, so a Tokyo trip day's 8-22 window read 22:00 to 12:00 Tokyo time (the night), and its outfits and packing skewed cold for eastward travel.
**Decision:** a trip carries `time_zone` (0057), the geocoding answer's `timezone`, canonicalised by `canonicalTimeZone` and written only by `setTripDestination` with the coordinates (invalid or missing: null). The weather caches key on `(latitude, longitude, time_zone)`; a trip's forecast and normals are asked in its zone, the home's in `APP_TIMEZONE`. Nothing is learned on a GET.
**Known 0.1 limits:** "today while travelling is home's": which trip days are left, "Wore it" and the calendar follow `APP_TIMEZONE`, so across the date line a trip day can lack a forecast and shows its typical weather instead. Trips located before 0057 keep APP_TIMEZONE until their destination is re-saved: geocoding has no reverse lookup, and a backfill job probing the forecast per trip was not worth a job for a handful of rows.
**Consequence:** a new reader of a trip's weather passes `zonedIn(trip.location, weather.timeZone)`; a new writer of a trip's place goes through `setTripDestination`. Rolling back past 0057 needs the down script in `docs/operations.md`.

## 2026-11-14 — Select mode is one selection several verbs act on (#677)

**Why:** select mode was wired to one verb (Set…) and returned to the plain grid, so a second property, a capsule or a wash meant selecting again, and only loaded tiles could be selected.
**Decision:** every verb (`/wardrobe/bulk`, `/bulk/capsule`, `/bulk/washed`, `/bulk/archive`) posts the same form and answers 303 to `?select=1` with `selected=<ids>` (or `all=1`) checked again. "Select all N" posts `all=1` and the filters, never ids; the server resolves them through the grid's own `gridWhere` (`gridIds`), one predicate. Archive needed a list form of the status writer: `setGarmentsStatus` (rows locked in id order, one update) is now the writer and `setGarmentStatus` its one-garment answer, so there is still one writer. The verbs are online only (`data-needs-network`): "all" is resolved server-side, so nothing is queued.
**Consequence:** Archive and Mark washed are `webOnly` (a client keeps its own selection and calls the per-garment writes or `POST /garments/washes`); Add to capsule twins `changeCapsuleMembers`. Select mode's context now reads `count` and `capsules` (3 statements, was 2).

## 2026-11-14 — Agent writes carry the token that made them (#682)

Why: rows an MCP tool wrote (entries, trip outfits, outfits, garments) looked hand-made; the owner could not tell what Muse did.
Decision: one shape, `src/web/write-origin.ts`: stamping writers take a required `madeBy: WriteOrigin` (`originOf(ctx)` on MCP, `BY_PERSON` elsewhere; named `madeBy` because `origin` is already the outfit's #659 field). Entries add `planned_by = 'agent'` + `planned_by_token_id` (ranked `auto < agent < user` in `calendar/planned-by.ts`); trip outfits `planned_by_token_id`; outfits and garments reuse `proposed_by_token_id` / `suggested_by_token_id`, mapped as `addedByTokenId` with their SQL names kept (no rename churn). The name is read live (tokens are revoked, never deleted, and cannot be renamed); the garment's column is a soft reference with no FK, because a grantee's agent stamps the owner's garment and deleting the grantee must leave "Agent". Viewer rule: the token's author sees its name, the owner "<first name>'s agent", anyone else "Agent", applied in SQL (`agentLabelSql` with the viewer), so no row carries the author or another's token name; `agentName` only words the label. Muse's needs, suggestions, proposals and rounds read it too (`museLabelSql`): no other reader joins a token's name. Since the token no longer means "a suggestion" or "a proposal", only `suggested_at` / `proposed_at` mark one: every Muse reader tests them, never the token.
Consequence: MCP_WRITES' required `attribution` says what each tool stamps; `mcp-attribution.spec.ts` runs every `stamps` and `none` tool, keeps agent-made rows out of the inbox and proposals, and reads the viewer rule per viewer, past the grantee's account deletion. update_garment and add_garment_copy stamp nothing (edits), which narrows #682. The badges in the views are a follow-up issue.

## 2026-11-14 — Offline notices derive from the queue kinds (#658)

**Why:** the trip's offline note said packing needs a connection while ticks queue, the fallback page sat under a "showing saved data" banner, and a queued tick left the counter and the "Saved" line as they were.
**Decision:** `offlineNotice(kinds)` (`src/offline-writes.ts`, pure) maps a page's `data-offline-queue` kinds to none / wears / washes / ticks / changes, and the page renders the matching `offlineNotice.*` string (the trip page derives its kinds from the controls it draws). The global banner says dimmed controls need a connection, once. `/offline.html` carries `data-offline-fallback`, which makes connectivity.js hide the banner, and links `OPENS_STALE`'s tab roots. The outbox sets `[data-packed-count]` from the checked ticks and empties the autosave status when it queues.
**Consequence:** a page that gains a queueable control joins its kinds list; no string may say a queueable write needs a connection.

## 2026-11-14 — DATA_PATH is identified by a marker, not by its contents (#650)

**Why:** a container started on the bare NFS mountpoint read as "every photo gone": reconciliation deleted every pending row and reported success, and uploads landed where the remount hid them.
**Decision:** `claimStorage` (`src/web/files/storage-identity.ts`, run by `createPhotos` in every process) writes `.closet-storage` (`installId`, `createdAt`; temp + rename) only on an empty `file` table or when the directory holds the sets of 90% of the rows (`ADOPT_MIN_COVERAGE`: a mountpoint's stray uploads never adopt it); anything else, or an unreadable marker, refuses (`StorageIdentityError`). It is created exclusively (`link`, EEXIST adopts the winner), so a server and a CLI booting together agree on one install id. Readiness and each reconciliation run re-read it against the claimed id; reconciliation also refuses rows with zero stored sets. Neither refusal yields to `--force`.
**Not done:** the install id is not copied into the database, so a share swapped with another install's before a boot passes. That needs a one-row table (a migration); proposed for a follow-up rather than built here.
**Consequence:** a backup of the photos must include the marker; recovery and re-adoption are in `docs/operations.md#photo-storage-marker`.

## 2026-11-14 — A workflow file that does not parse cannot merge, and a silent nightly is reported (#635)

**Why:** #532 put a bootstrap step between `uses: actions/checkout` and its `with:`; GitHub refused nightly.yml, so no scheduled run existed for two days and nothing said so (no PR job parses workflows; a nightly that never starts opens no issue).
**Decision:** `make actionlint-check` (in `ci-guards`, so both hooks and ci-quick) runs `scripts/ci/actionlint.sh`: the upstream release, pinned by version and sha256, cached under `~/.cache/closet`, never vendored. The npm `actionlint` wasm is 1.6.x (rejects `ubuntu-24.04`) and was refused. `nightly-watchdog.yml`, a file of its own, runs `scripts/nightly-staleness.sh` daily: no completed scheduled nightly in 48 h opens or updates one issue.
**Consequence:** the first run on a machine needs curl and network (or `ACTIONLINT_BIN`); a version bump needs the four checksums from the release's checksums.txt.

## 2026-11-14 — A warm whose list a drop overtook runs again (#812)

**Why:** the first signed-in page claims the cache from the sign-in page's empty owner, which is a drop (generation +1). A warm already fetching its list then found the claim stale, returned with nothing stored, and nothing re-queued it: the device stayed unwarmed until its next load or visibility event (the trips spec's offline step failed first try, and sometimes never saw the trip).
**Decision:** `fetchWarmList` sets `warmAgain` when its claim is refused for a moved generation, so `warmPages` runs once more in the new generation; no second queue. A spec cannot hold a worker's request with `context.route` or wait on its console reliably (Playwright attaches to a service worker after it has started): it holds a worker request by wrapping `fetch` inside it (`holdWarmList`).
**Consequence:** a drop mid-warm costs one more run, never a lost one. A spec asserting the warm calls `withoutWarming(context)` and `warmOnce(page)` so it alone decides when the single WARM_PAGES goes.

## 2026-11-14 — Third-party notices are generated at build and served, forecasts credit Open-Meteo (#640)

**Why:** client files are minified or copied without their banners, `@fontsource` (OFL 1.1) is a devDependency absent from the final stage, and Open-Meteo's data is CC BY 4.0 with no credit shown.
**Decision:** `npm run generate:notices` (`scripts/third-party-notices.ts`, in `build` before `generate:sw`) writes `public/THIRD-PARTY-NOTICES.txt` from `package-lock.json` (every non-`dev` package, plus the build-bundled fonts, daisyUI and the workbox modules with their dependencies) and each installed package's licence files, no new dependency; icons (Heroicons, Hugeicons, MIT) and the weather credit are hand-written sections. It is served by the static root (`/THIRD-PARTY-NOTICES.txt`: a static path, revalidating since /about links it without `?v=`, not precached) and the image gets it with `public/`. Every forecast surface renders `OpenMeteoCredit` (`src/web/weather/views.tsx`): plain text, no link.
**Consequence:** a new `CLIENT_MODULES` entry or bundled devDependency must be in the lock's production tree or `BUNDLED_AT_BUILD` (`third-party-notices.spec.ts` fails otherwise). Optional platform packages appear only where installed.
**Versions are omitted** from the public notices (an anonymous fingerprint of known-vulnerable server dependencies); names, licences and licence texts are what a notice needs. Normals are Open-Meteo data too, so the credit shows on typical days as well.

## 2026-11-14 — Reconciliation quarantines unexplained photo sets (#649)

**Why:** after a database restore from an older dump, the photo sets of garments added since have no `file` row and are the only copy; a dozen of them passes the wholesale guard, so the nightly unlinked them.
**Decision:** the orphan pass renames each set into `DATA_PATH/.trash/<APP_TIMEZONE day>/<base name>/` (`PhotoStorage.quarantine`; a second set of a name that day gets a `~<hex>` entry, never an overwrite), and the same run purges day directories older than 30 days (`TRASH_RETENTION_DAYS`), not while the guard refuses. `--restore-from-trash` links files back whole or not at all, stamped now, and refuses over a live set. Unreferenced rows' sets, pending photos and superseded variants stay direct deletions: a row explains them.
**Consequence:** DATA_PATH holds at most 30 days of orphans. A restored set without its row is quarantined again the next night; re-attaching is out of scope.

## 2026-11-14 — One AgentBadge shows who made a row (#822)

**Why:** #821 resolved the viewer's label in SQL (`agentLabelSql`) but nothing in the app showed it.
**Decision:** `src/web/agent-badge.tsx` words an `AgentLabel` (`agentName`) as a `badge-soft badge-secondary` pill, the name truncating inside it, "Made by <name>" for assistive tech. Pages get the label as one more column of their own statement (the Saved tab's `savedOutfitsSql`, the wishlist's `ownItemsSql`, the garment page's existing context), so no statement count moves. Muse's rows keep "From Muse" and get no second badge.
**Consequence:** the month grid shows none (its cells are collages only). A new surface for an agent-made row adds its label to its own query and renders `AgentBadge`, never a token name read another way.

## 2026-11-14 — The database records its photo storage's install id (#833)

**Why:** #650's marker proved DATA_PATH is a closet install's storage, not this database's: another household's or a staging copy's marked share mounted before a boot was accepted.
**Decision:** a one-row `install` table (boolean primary key checked true; not synced, no owner) holds the marker's install id, written by the claim that writes or adopts the marker, or from the marker found when no row exists (the deploy pairs production with its own share). A different id is `unpaired`: with `APP_ENV=production` boot, CLIs and reconciliation refuse; elsewhere one warn line (worktrees share pgvault-dev with their own DATA_PATH). Readiness never reads the row: it compares the marker with the id claimed and paired at boot, so database trouble never reads as storage trouble. A marker written over an unmarked share takes the row's id, so a 90% re-adoption pairs. Re-pairing is `maintenance:reconcile -- --repair-storage-identity --confirm`, never a hand SQL: it reads the marker and never writes one.
**Consequence:** production's reconciliation costs one more statement (4). A database repointed under a running server is caught by the next reconciliation and boot, not by readiness. A database restored without its `install` row pairs with whatever marked share it next boots on, as the deploy did.

## 2026-11-14 — The database out of reach is a 503 busy, captured once per outage (#643)

**Why:** with pgvault down a signed-in phone got the error handler's JSON as its document (the root hook threw before building a page context), every request was a Bugsink event, the worker served the 5xx over its copy, the pool had no client timeouts (a blackholed host waited on the kernel), and `errorFields` cut the Postgres reason off behind Drizzle's 200-character statement.
**Decision:** `TimedPool.connect` fails as `DatabaseUnreachable`; `isDatabaseUnavailable` (`src/db/errors.ts`, over the one cause walk in `src/driver-error.ts`) adds class 08, 57P01-03 and a connection lost under a Drizzle query (errnos only there: an outbound fetch has the same ones). `describeError` answers it as `DatabaseUnavailable` (503 `busy`, `Retry-After: 5`), warn with the error; `DatabaseOutage` captures the first per outage, ended by createDb's `onAnswer`: a connection opened or one given back with its last query answered (a full pool under steady load opens no connection, so a `connect` event alone could leave the latch set). pg-pool's queue timeout (the same `connectionTimeoutMillis`, no socket opened) is `PoolExhausted`, a 503 `busy` that is never captured and never begins an outage. The root hook builds a signed-out `ViewContext` before rethrowing. The worker's NetworkFirst (`ServerFirstPages`) takes `serverUnavailable` answers like a timeout, in `_handle` because a preload response skips the fetch plugins. `DbTimeouts` gains `connectMs` 5 s, `queryMs` (statement + 1 s) and keepalive, shared by the listener. `errorFields` reads innermost first.
**Consequence:** a pool saturated for 5 s answers `SERVER_BUSY` instead of waiting. node-postgres's `query_timeout` leaves the statement running, so `TimedClient` ends a timed-out connection (a transaction's ROLLBACK otherwise waited behind it and the busy connection was pooled again). The worker learns an account only from a 200 HTML answer (`renderedAccount`): the busy page renders signed out. Sentry's Dedupe drops a second outage's event identical to the previous event, so a spec counts outages by the `Db` warn line. A pg bump re-checks the codeless messages in `errors.ts`.

## 2026-11-14 — The home calendar reads a trip's days, nothing more (#684)

**Why**: a trip was invisible to the week: "Plan my week" dressed Lisbon days for Brooklyn's forecast, and a new trip's destination needed a second Find before its forecast showed.
**Decision**: trips stay standalone lists; `src/web/trips/away.ts` (`awayTripsSql`, folded into each reader's existing statement, so no page pays a round trip) is the one cross-reference. The week and Today show "Away" linking to the trip; `planMyWeek` skips trip days and says so; a trip's create and re-dating remove the planner's unworn entries on its days from today on (a trip logged after the fact keeps past plans) in their own transaction, and the re-plan any left (one rule, `removeAutoEntries`), never a person's or an agent's. A new trip's form picks its destination from the weather's search (the trip page's Find, in the form: `DestinationPicker`), and the create stores the pick through `setTripDestination` in its own transaction (`createTripAt`; the API's `place`). Not a lookup at save: "exactly one result" rarely holds, a post-commit search could fail after the insert (a retry then duplicates the trip), and every create would be an unthrottled outbound search.
**Consequence**: a new reader of "days the planner may fill" goes through `splitAwayDays`. Only the new-trip form has the picker; an edit's new name still clears the place and offers Find. Packed garments are not held back from home plans (out of scope).

## 2026-11-14 — A job that left someone out ends as a failure (#687)

Why: `timeJob` records `failure` only when `run()` throws, but reminders, the re-plan and reconciliation caught per person (or refused) and returned, so a person's reminder failing daily, a refused guard or photo rows without bytes showed a green dashboard; the re-plan also claimed the day after a failure.
Decision: the per-person loop is unchanged; the scheduled wrapper (`*Whole`, `src/metrics/partial-failure.ts`) throws `PartialFailure` after the others finished when `failed > 0`, the run was refused or `missingOriginals > 0`. `JOB_OUTCOMES` is unchanged. A failed re-plan leaves its day unclaimed and is retried at 5, 15 and 60 minutes (`ReplanRetries`, in process: no table, a restart only retries sooner), the fourth failure claiming the day as before; only the first failure of a person-day is counted, so one metric and one capture, not one a minute. A forecast fetch that fails with nothing cached is no forecast (`userWeatherOrNone`), never a failed person.
Consequence: a new per-person job throws at its end the same way; callers wanting the report call the unwrapped function.

## 2026-11-14 — Each re-plan job reports its own first failure (#858)

Why: the minutely re-plan and the morning reminder share one `ReplanRetries`; a reminder failing first used up the person-day's single `reported` slot where nothing counted it, so `replanWeeksWhole` never ended as a PartialFailure.
Decision: the retry schedule stays shared; "first failure" is tracked per job (`ReplanJob`: `replan`, `reminders`) and the reminder counts its own into its `run.failed`.
Consequence: a person-day failing in both paths yields one failure metric and capture per job; a reminder whose re-plan failed still sends and its run reports `failed`.

## 2026-11-14 — The outbox gives up on a record the server keeps failing (#691)

Why: `replayVerdict` retried every 5xx forever and the drain stops at the first retry, so one deterministic 500 left every later queued write unsent with no sign online. A per-record count alone would let a server-wide outage (restart, deploy) fail the whole queue.
Decision: a 5xx counts against a record only when the server answers another record properly in the same drain (`replayQueue`: the head waits as a suspect, the next is tried); 5 counted answers within 10 min fail it ("server") and the drain goes on. Two 5xx in a row, or a lone record, back off and spend nothing. Network errors, timeouts, 408, 429 and 503 (the busy page) never spend it; they neither spend nor clear the count. The counters are optional fields on the IndexedDB record, so no schema bump.
Consequence: an outage never fails a wear; a lone poisoned record retries until a neighbour proves the server healthy. A tap on a failed record's key is sent as a newer intent.

## 2026-11-14 — A model the queue cannot have is a state of the queue (#689)

Why: `runnerReady` caught a refused download, a bad checksum, EACCES or a missing onnxruntime binding, slept 5 min and claimed nothing, while `cutout_queue` read `up` (it reported only "started") and every open garment page polled every 2 s forever.
Decision: the queue owns an explicit state (`src/cutout/queue-state.ts`: stopped, running, waiting-for-model with a closed kind), moved only by `queueTransition` through `CutoutQueue.transition`, which logs and captures the first failure of an outage and each new kind once (source `cutout_model`). The binding is proven by a short-lived model process answering `probe` (`ModelRunner.ready`), never by loading onnxruntime in the web process. `cutout_queue_oldest_age_seconds` comes from the depth's own count (no extra statement). The pending poll backs off by a poll count in its URL (2 s for 30 s, then 10 s), no server clock or per-page state; past 2 min it stops with a "queued" line only while the queue is waiting-for-model, since a busy working queue (a bulk upload) would otherwise strand cutouts that land seconds later (review of #864).
Consequence: a smoke boot with the placeholder model reads `cutout_queue` down (`checksum`), still 200. A new way the model can fail adds a kind and its fix, never a free-text reason in the body.

## 2026-11-14 — A switched context closes through `closeSwitchedContext` (#867)

Why: `networkSwitch`'s `context.route` handler awaits `abort()`/`fallback()` per request. A device left offline with queued writes (trips, offline-writes) still makes requests (outbox replays, heartbeat), so `context.close()` could run while a handler was pending; its call then failed with "Target page, context or browser has been closed" and that surfaced at `close()`, passing on retry.
Decision: such a context ends with `closeSwitchedContext` (`test/support/service-worker.ts`): `unrouteAll({ behavior: 'wait' })`, then `close()`. Each scenario's `finally` is still the one owner of its context.
Consequence: a new spec using `networkSwitch` on a context it closes uses the helper, never a bare `close()`.

## 2026-11-14 — A removed entry prunes only the one-off it created (#748)

Why: pruning every unheld idea/planner outfit when an entry went also took outfits that existed before the entry (a reused planner outfit, an idea outfit picked earlier); only the planner's `week_plan_entry.outfit_created` said who made one, and Wear this had nothing.
Decision: `outfit_calendar.outfit_created` (nullable boolean, 0060), written true by the pick that created the outfit (createOutfit's plan, wearIdea, Change), null otherwise; `deleteEntry` reads only it (the planner's `week_plan_entry.outfit_created` goes stale when Change gives the entry an existing outfit), the outfit is origin idea/planner and nothing holds it (`removeUnheldOutfits`, which never deletes person/agent).
Consequence: existing entries are null, so their outfits are kept as before (planner entries made before 0060 lose x-pruning until re-planned). The column is internal: not in the sync feed or the API.

## 2026-11-14 — A 5xx makes a queued write stuck, never failed (#865, #866; replaces #691's budget)

Why: #691 failed a record after 5 counted 5xx, but only if a neighbour was answered, i.e. it inferred server health. Three review rounds found the inference wrong each way (a lone poisoned record never failed; an outage could fail valid writes; evidence went stale), and a durable health stamp only moved the error.
Decision: no inference, nothing dropped. 3 consecutive 5xx (`STUCK_AFTER_SERVER_ERRORS`) make the record `stuck`: still pending, skipped by the drain with its key, listed in the notice with Try again and Discard. It is retried when a record saves in a drain or after 30 min (`STUCK_RETRY_MS`), and stays stuck while it fails. Other keys keep going; the network, 408, 429 and 503 still stop the drain and count nothing.
Consequence: a server-wide outage marks records stuck and loses none; a poisoned wear waits for the user. A same-day wear and wash are different keys, so their order rests on the taps' `day`/`at` (absent on pre-#676 records).

## 2026-11-14 — Stuck retry ladder; Try again and Discard take the drain turn

Why: a Postgres blip answers 500 behind a live heartbeat, so writes went stuck for a flat 30 min (#877); Try again/Discard raced a replay in flight (#878, #881).
Decision: a stuck record retries after `stuckRetryMs` (1 min, doubling per further 5xx, capped at `STUCK_RETRY_MS`); a negative stuck age is due; the notice buttons run inside the drain lock (`exclusively`).
Consequence: a poisoned record is retried a little more often early on; no second concurrent replay of a record.

## 2026-11-14 — `closeSwitchedContext` unroutes with 'ignoreErrors', never 'wait' (#886; replaces #867's 'wait')

Why: `unrouteAll({ behavior: 'wait' })` awaits every in-flight handler invocation, and `networkSwitch`'s handler awaits `route.abort()`, a browser round trip Playwright races only against the request's page or worker closing (a request tied to neither races a scope that never closes). One unanswered abort hung trips' teardown until the 30 s test timeout. A handler that never settles reproduces it: 'wait' never returns, 'ignoreErrors' returns at once.
Decision: setOffline(true), `unrouteAll({ behavior: 'ignoreErrors' })` (Playwright drops in-flight handlers' target-closed errors without waiting on them, the #867 failure), then close().
Consequence: teardown waits on no handler. A route handler on a switched context must not catch its own `abort()` rejection: Playwright then never marks the route handled and the invocation stays pending.

## 2026-11-14 — The schema check has three states; an older image refuses a newer schema (#651)

Why: redeploying a previous `sha-` image after a migration booted (drizzle's `migrate()` finds nothing newer than its last row) and old code wrote to the new schema; destructive migrations ran under the hourly autoupdater with no dump taken.
Decision: `schemaState` (`src/db/migrate.ts`): behind / current / ahead, the one rule for the boot (`SchemaAheadError`, checked first, writes nothing), the CLIs (exit 1) and `/health/ready` (`migrations` down with `schema`). A migration is identified by `created_at` (the journal `when`), drizzle's own key; `hash` is never re-read by drizzle, so it decides nothing. A newest row the journal lacks is ahead, whether newer or not (a branch build's migration too).
Consequence: a rollback either restores the pre-migration dump or undoes each newer migration and deletes its row (`docs/operations.md#migrations-and-rollback`; the 0057 steps now delete its row). The deploy takes `pg_dump -Fc` whenever the image has pending migrations, kept until the next: the deploy script is homelab's, tracked there.

## 2026-11-14 — Background removal can be switched off (`CUTOUT_ENABLED`); the image keeps its own platform's onnxruntime binary (#690)

Why: `main.ts` always fetched the 940 MB model and the child peaks near 3 GB RSS, so on a 1-2 GB host every photo ended on "Try again"; a broken Hugging Face URL left no clean way to run without cutouts. The Dockerfile also deleted linux/arm64's binary unconditionally.
Decision: `CUTOUT_ENABLED` (default true). Off: `bootModelRunner` returns no runner (no `CutoutModel`, no download), `serve()` starts no queue and no retry, new uploads and rotates start `none` through `initialCutoutState` (no new photo state), and the queue sits in a terminal `disabled` state of #689's machine rather than `stopped`+reason: `stopped` means "not yet or no longer running" and reads as down. `/health/ready` reports `cutout_queue` `up` with `disabled: true` (the contract allows only up/down). The Dockerfile deletes every onnxruntime binary directory not matching BuildKit's `TARGETARCH`.
Consequence: the API's photo-write answers may now say `none`. A photo already `pending` or `failed` when the switch flips is shown as `none` at read time by every surface (`shownPhoto`, `cutout-shown.ts`: the garment page and poll fragment with no spinner, poll or "Try again", the API's garment reads and the changes feed with no `pending` to poll for; MCP exposes no cutout status), never rewritten, so turning removal back on resumes it; a hand-posted retry is refused (`not-allowed`). A rotate with removal off turns an existing `ready` or `none` cutout along with its photo (stored `edited`), since nothing would re-cut it. `serve()` starts the queue from `config.CUTOUT_ENABLED` alone, never from a runner being passed.

## 2026-11-14 — The changes cursor carries a sync epoch; a restore bumps it (#652)

Why: a database restored to an older revision reuses revisions and serial ids a device already holds; its cursor read `> 500` forever and never learnt the lost rows were gone.
Decision: one-row `sync_epoch` table (a random uuid, `bumped_at`), not a column on `install`: that row exists only once photo storage is paired, its id is NOT NULL and the storage repair upserts it, while the epoch must exist from the migration on. Random, never a counter: two restores of one dump would mint the same next integer. The cursor carries it as `e`; another is a 410 `cursor_expired`. It is cross-joined onto the wardrobes statement, so a page sends no statement more and no process cache goes stale when a CLI bumps it. A cursor without `e` (pre-#652) is current until the first bump: nothing was restored before it, so the deploy re-syncs no device. Second guard: a position above its wardrobe's current revision is a 410.
Consequence: `bumpSyncEpoch(db)` (`src/db/sync-epoch.ts`) is the post-restore step #653's CLI runs; until then a restore is caught only by the revision guard, and only where the restore went below the device's revision.

## 2026-11-14 — Deletes ask in the app's sheet or offer Undo, never confirm() (#686)

Why: the 11 `hx-confirm`/`data-confirm` sites fell through to the browser's confirm(), titled with the server host, unstyled in the installed app; reversible removals asked anyway, and a page's guess of "reversible" and a client-posted Undo were both forgeable or stale.
Decision: one `htmx:confirm` + PostForm `submit` listener (`public/js/confirm-sheet.js`) over one `<dialog>` in every body; the outbox's discard uses `confirmAction()`. A calendar entry's Remove acts at once with an Undo toast only when the restore is exact (unworn, not an agent's, no one-off pruned); the SERVER decides (`deleteEntry({ asksFirst })` rolls back and answers 409 + `closet:confirm` unless `confirmed=1`), and Undo posts only a token for an in-process snapshot (`createUndoStore`, 30 s, owner-scoped, single use; web-only, `createCalendarEntry` is the API twin). One-off outfits keep the sheet: recreating a pruned outfit was not worth the code, and deferring the prune would leave unheld one-offs in Saved.
Consequence: `@native-confirm` guard; Playwright's `test` comes from `test/support/fixtures.ts`, which fails a scenario on any native dialog. A restart or the TTL loses Undo, nothing else.

## 2026-11-14 — After a restore: one command, and a photo with nothing stored is marked, not broken (#653)

Why: restore was never a named operation: its steps were gotcha paragraphs of raw `update file set` SQL written before the sync triggers, which refuse it (no owner lock) or let it pass unseen by devices, and rows whose bytes were gone drew broken tiles forever.
Decision: `maintenance:after-restore` bumps the sync epoch, revokes push, releases leases older than 2 × the model timeout (per row, `release` naming the row's worker) and reconciles as a dry run, listing missing originals from the plan. `maintenance:repoint-cutout` goes through the state machine: `rederive` for ready/edited (status kept), `edit` for none/pending/failed; edit and rederive may carry a null key (the unkeyed set). Coordinator's decision: nullable `file.original_missing_since` means "nothing left to show" (original AND the row's nobg and thumb absent), set and cleared by reconciliation's plan in one owner-locked statement after the deletions (a failure is reported, costs no deletion; dry runs never mark), cleared by repoint too; 0062 extends `closet_sync_touch_photo` so the garment's revision moves. The photo-ref helpers answer no photo while marked; the API leaves `photo` out and adds `photoMissingSince`.
Consequence: no raw SQL for operators; a hand fix follows `src/db/AGENTS.md`'s recipe, which `after-restore.spec.ts` runs. Writes find a photo by `photo_id`, never through the ref helpers. Revived sessions and tokens are #908.

## 2026-11-14 — DATABASE_SSL is a mode, DATABASE_NAME the database (#694)

Why: `DATABASE_SSL=true` meant `rejectUnauthorized: false` (pgvault's self-signed certificate), so a managed Postgres over the internet ran TLS anyone on the path could impersonate, with no setting to fix it; `DATABASE_SCHEMA` named the database. 0.1 freezes the env names.
Decision: `DATABASE_SSL` is `verify` | `no-verify` | `off` (default), `DATABASE_SSL_CA` a PEM path for `verify` only (`databaseSslMode`, `sslOption`); `false` reads as `off`, `true` as `no-verify` with a boot warning. `DATABASE_NAME` wins over `DATABASE_SCHEMA`, a deprecated alias that warns. Warnings go through `loadConfig`'s `onDeprecated` (main.ts logs them; config cannot log).
Consequence: `true` flips to `verify` in the first release after homelab's compose stops using the old names (it sets `DATABASE_SSL: "false"` and `DATABASE_SCHEMA`, so production never relied on `true`); then `true` and the alias's warnings go with the next env cleanup. Transaction-mode poolers stay unsupported (docs/operations.md).

## 2026-11-14 — Production runs no autoheal; an unhealthy container is only marked (#696)

Why: the 2026-10-13 health entry said homelab "still has to add the `autoheal: "true"` label", and the runbook told an operator an unhealthy container restarts itself; production has no autoheal container, so an operator waited for a heal that never came.
Decision: no restarter, on purpose: the optional checks (`cron_jobs`, `cutout_queue`, `storage`) report what a restart does not fix, and a restart loop would cost the household the app. The runbook (Health, Permissions) now says an unhealthy container is only marked and is restarted by hand.
Consequence: supersedes that entry's autoheal consequence (homelab owes no label). Docker's restart policy still restarts a crash or a refused boot.

## 2026-11-14 — A boot failure reaches Bugsink, and shutdown fits docker stop's 10 s (#696)

Why: main.ts's error tracker was made inside createApp, so a boot that failed (refused migration, unmounted share, taken port) was logged but never captured, and a crash-looping container was visible only in its logs. The stop bounds summed to 15 s (timers) + 5 s + 10 s (cutout) + 2 s (tracker) against Docker's default 10 s grace, so a deploy during a slow push send was SIGKILLed before the cutout lease was released.
Decision: main.ts makes the tracker first (`createAppErrorTracker`, passed through `AppOptions.errors`) and its boot catch calls `reportBootFailure` (capture `source: process, origin: boot`, flush 2 s). The stop bounds are one budget (`src/shutdown-budget.ts`): timers 2 s, cutout listener 1.5 s + loop 2.5 s (the weather refresh settles inside the same 4 s), tracker 1 s: 7 s of bounded phases under an 8 s budget; `shutdown-budget.spec.ts` fails if they stop fitting. Shrunk rather than asking homelab for a `stop_grace_period`.
Consequence: shutdown waits 1.5 s for a timer run, then aborts it (`ScheduledJob`'s `run(signal)`, `JOBS_ABORT_GRACE_MS` 0.5 s more); a reminder run abandons its send and gives back the claims of messages the sender has not reported (`sendEach`'s `onReport`, `releaseReminderClaims`), so a stop mid-send loses no reminder (a send out but unreported may repeat once; the tag replaces it). Open push sockets still keep the process alive until they finish or Docker's SIGKILL at 10 s. The request drain, the pool's end and the exit are unbounded and live in the 2 s margin.

## 2026-11-14 — A run's abort gives back every unsent claim, whatever step it is in, and ends `interrupted` (#914)

Why: #912 honoured the abort only inside `sendAll`: aborted while composing, the run outlived the grace and its claims were lost; aborted before `sendEach`, every message still went out and then the claims were released (a repeat). Giving back also went through `markFailed`, so a deploy read as a `PartialFailure` plus a Bugsink event.
Decision: `sendDueReminders` owns the claims: every step after the claim (readBatch, each morning's compose, the send) is abortable and never starts once aborted; on `ShutdownAbort` it gives back every claim `sendEach` had not reported (`giveBack`) and sets `run.interrupted`; `sendDueRemindersWhole` then throws `JobInterrupted`, which `timeJob` records as `interrupted` (no capture) and the scheduler logs at info. Claiming stays before composing, not after: the winner of the claim is the server whose re-plan's swaps the reminder says, and the loser composes nothing.
Consequence: this supersedes the #696 entry's "abandons its send" wording: the whole run, not only the send, stops and gives back.

## 2026-11-14 — A restore ends every session through the sync epoch, and revokes every token (#908)

Why: a session dies only when its `pwf` stops matching the hash, and a restore brings the old hashes back with the sessions, tokens and subscriptions revoked after the dump; nothing in the dump can say what was revoked since.
Decision: the session cookie carries the restore epoch as `sep` (`restoreEpochSql`: `sync_epoch.epoch` once bumped, null before the first bump, so pre-#908 cookies stay valid until a restore), read in the account statements sign-in, registration and a password change already send, and compared by the resolver in its one lookup. `maintenance:after-restore`'s existing bump is therefore the session revocation; tokens go per user through `revokeAllTokensStatement`, push as before. Rejected: an `iat` floor (second granularity, and DB time against the JS clock) and a session table (more machinery than a rare restore justifies).
Consequence: one epoch now owns both cursors and sessions: anything else that ever bumps it signs the household out too, and a per-user "sign out everywhere" needs its own column beside `pwf`.

## 2026-11-14 — A reminder run's abort cancels its compose and re-plan, never abandons them (#920)

Why: #918 stopped _waiting_ on an aborted compose (`guard`), but the compose ran on: `replanToday` could commit swaps and send the swap notice after its claim was given back, use the pool while shutdown closed it, and `markFailed` a run already logged; a give-back that threw still ended `interrupted`, losing reminders with no alert. Third round on this path, so the structure changed, not an edge.
Decision: the run's `AbortSignal` is threaded into `readBatch`, `morningPayload`, `replanToday` and the forecast reads (`ReadOptions.signal`: an ask stops waiting on the cache's refresh, which `settled()` still awaits); each checks it at its step boundaries, the re-plan before its commit too, so an abort throws and rolls back. The run awaits every step it started, then gives back; `interrupted` only when every unsent claim was released, else `lost` makes a `PartialFailure`. The send alone is still not awaited after the abort: web-push takes no signal and a device's socket timeout (10 s) exceeds the grace.
Consequence: a step the signal cannot cut (a statement in flight, the owner lock's 5 s wait, a swap notice already started) holds the run past the 500 ms grace; stop() then gives up on it as for any job, and its give-back may meet the ended pool, which is now a captured failure, not a silent loss.

## 2026-11-14 — A photo is marked missing when its original and its nobg are both gone (#917), superseding the thumb rule of the #653 entry

Why: the #653 rule marked a photo missing only when original, nobg and thumb were all absent, so a row left with a lone thumb drew a tile its pages cannot show (they render the original or nobg, never the thumb).
Decision: `file.original_missing_since` means "its pages cannot show it": the original AND the row's nobg are absent, whatever the thumb. Everything else in the #653 entry stands (set and cleared by reconciliation's plan, cleared by repoint, dry runs never mark).
Consequence: a lone thumb no longer keeps a photo unmarked; the photo-ref helpers and the API's `photoMissingSince` follow the new rule.

## 2026-11-14 — Each order email gets its own outcome (#693)

Why: the poll recorded an email only on success, so one that threw (a 9-digit JSON-LD price past `numeric(10,2)`, a NUL in a name) was re-read first every poll and stalled every later email, with a Bugsink event each poll; a newer email recorded first could also move the watermark past it.
Decision: `order_email` gets `status` (decided, failed, parked), `attempts`, `mailbox_failures` and `error_kind` (a SQLSTATE or name, never text; 0063). A read is caught per email; an email-level failure spends an attempt, 3 park it; a mailbox-level one (`JmapError.scope`: transport, auth, 5xx) fails the run and spends none, but 3 in a row on one email spend one. The watermark is the oldest failing email's arrival; every outcome upserts over a `failed` row only. The job fails while any email is failing, captured once per email (`PartialFailure.reported`). `parsePrice` and `plainText` bound what the extractor hands on to what the columns hold.
Consequence: a new failure path in the poll is classified by scope; a parked email is never retried (no UI yet: the row says why).

## 2026-11-14 — web-push and onnxruntime-node stay pinned; @sentry/node moves to 11 (#697)

Why: the runtime dependencies are brought current before the tag, except two whose newest release does not fit. web-push 4.0.0 is ESM-only (no CJS build, no types) and the build is CommonJS; onnxruntime-node 1.31.1 drops `bin/napi-v3` (binaries move to `napi-v6`, which the Dockerfile's per-arch pruning names) and only the real-model nightly can prove the model still cuts.
Decision: web-push stays `^3.6.7` (the range blocks 4; revisit with an ESM migration, not `require(esm)`); onnxruntime-node stays exactly 1.21.0 until a change that bumps it, fixes the Dockerfile path and passes the nightly. `@sentry/node` 11 ships a CJS build; `sendDefaultPii` is gone, so the tracker sets every `dataCollection` category off and `attachStacktrace: false`, keeping v10's events.
Consequence: `npm audit --omit=dev` is 0, so the pins cost no advisory; the reasons are in `src/push/AGENTS.md` and `src/cutout/AGENTS.md`.

## 2026-11-14 — @sentry/node returns to 10 (#934; supersedes the Sentry-11 part of the entry above)

Why: `@sentry/node` 11 hard-depends on `@sentry/bundler-plugins`, which pulls the `sentry` CLI (FSL-1.1-Apache-2.0, not OSI) into the AGPL production image; 11 fixed no advisory.
Decision: `@sentry/node` stays `^10` (the range blocks 11); the tracker sets `sendDefaultPii: false` again and leaves `attachStacktrace` at v10's default. The lockfile has no non-dev `sentry`, `@sentry/bundler-plugins`, `@sentry/cli` or FSL package.
Consequence: revisit when Sentry drops bundler-plugins from node's runtime deps or the owner settles licences (#638, #639); the reason is in `src/metrics/AGENTS.md`.

## 2026-11-14 — Order mail strikes count only an email's own fetch (#932, #933)

Why: #923 counted every mailbox-level failure as a strike on the email being read, so a 10-poll session 503, a 429 or a database blip parked healthy emails.
Decision: `failureScope` returns `email` (spends an attempt), `message` (that id's own body fetch: 5xx or wrong shape; a strike, 3 in a row spend one) or `outage` (everything else, every database error that is not a refusal of the email's values: no row written). Strikes left by the old rule are harmless: the next strike or outcome resets them.
Consequence: a new failure path picks one of the three in `failureScope` or `JmapError.scope`, nowhere else.

## 2026-11-14 — Old order-mail strikes are not reset by the next one (#938; supersedes the entry above's "harmless" sentence)

Why: `recordOrderEmailFailure` adds a strike to the stored `mailbox_failures`; it resets only when strikes spend an attempt, on an `email` failure or a decided outcome.
Decision: no data fix; an email left at 2 by the old rule spends one attempt on its first `message` strike, at most one early attempt of three.
Consequence: `src/web/wardrobe/order-mail.md` says so; a future counter change states what it does to stored values.

## 2026-11-14 — The order-mail poll fetches by allowlist, every redirect judged (#698)

Why: link selection was a deny list applied once to the unwrapped href, and redirects were followed unjudged, so a tracker in front of "Cancel this order" or a single-use sign-in link was requested from the home IP.
Decision: `judgeLink` fetches only https product paths (`isProductLink`) and at most 2 opaque trackers of a known shape whose anchor text names no action; the fetcher's `mayFollow` asks `isProductLink` of every redirect before it is resolved (`redirect-not-followed`). Fail closed: unknown product shapes, `?code=` and the "host that already yielded a product" bypass are refused.
Consequence: a shop whose product URLs fit no shape lists nothing; widen `isProductPath` or the tracker shapes with a spec, never the deny words alone. `src/web/wardrobe/order-mail.md`, Gotchas.

## 2026-11-14 — One bearer gate for /mcp and /api; refusals limited per address; no MCP batches (#667)

Why: `/mcp` parsed up to 1 MiB of JSON before its 401, had no limit for refused callers, and counted a 100-message batch as one request against `MCP_LIMIT`.
Decision: `createBearerGate` (`src/web/auth/bearer-gate.ts`) is both surfaces' onRequest token check. Refusals, and only refusals, count on one `BEARER_REFUSAL_LIMIT` per `request.ip` (30 a minute); past it a missing, malformed or unknown credential is a 429, a revoked or other-kind token still the 401 (`authenticateToken` now reads by hash alone and says which). A JSON-RPC batch is a 400 `-32600` before any server is built. `WWW-Authenticate` is set only by the error handler, for every bearer-surface 401.
Consequence: a valid token is never throttled by its address, so a household behind one IP keeps working; the cost is one indexed SELECT for each throttled `closet_` guess. Past the budget, 401 versus 429 tells a prober that a token existed and was revoked: accepted, since it needs the revoked token's value. A pre-2025-06 MCP client that batches is refused.

## 2026-11-14 — An untrusted proxy shows in readiness; refusals past the budget log one summary (#671, #940)

Why: a proxy missing from TRUSTED_PROXIES makes SIGN_IN_LIMIT and BEARER_REFUSAL_LIMIT household-wide and nothing said so; and an address over its refusal budget still wrote one warn per revoked-token 401 and per 429 (the NAS log freeze, #632).
Decision: `UntrustedProxyWatch` (root onRequest hook) flags a peer whose `request.ips` is just itself while it sent X-Forwarded-For: one `Security` warning per boot, and the optional `trusted_proxies` check down (readiness stays 200, no peer in the body). `RefusalSummaries` counts refusals past BEARER_REFUSAL_LIMIT per address and writes one line per window, found by the next refusal of any address or by capacity (1000), never a timer; the 401 for revoked and wrong-kind tokens is unchanged.
Consequence: a direct caller can set the header and flip the check, so it prompts a look and never refuses. An address that stops while no one else is refused leaves its summary unwritten. The homelab compose default (172.16.0.0/12) and README value (172.23.0.0/16 for linuxbox_web, 172.16.53.0/24) both cover Caddy and the gate; the live `.env` is what the check now confirms.

## 2026-11-14 — The order-mail poll fails closed: no opaque tracker is fetched, deny words match inside segments (#946)

Why: #939 still decided two cases by deny lists: an opaque click tracker was fetched unless its anchor text named a listed action word (the tracker records the click on that first request), and a product path was refused only when a segment equalled a deny word (`/products/123/cancel-order` passed). A deny list cannot fail closed.
Decision: an opaque tracker (known shape, no plain target in its query) is never fetched, so the tracker fetch path, `MAX_TRACKERS_PER_EMAIL`, the anchor-text check and the anchors' text window in `html.ts` are gone; a tracker carrying its target in the query is still unwrapped and judged on that target. Deny words match word tokens (split on non-letters) of every path segment, on every path.
Consequence: a shop that wraps every link in an opaque tracker is not auto-imported (the household uses "Add from a link"), and `/products/confirm-hoodie` is refused: both accepted false refusals. Widen `isProductPath` or unwrapping with a spec, never a longer deny list. `src/web/wardrobe/order-mail.md`, Gotchas.

## 2026-11-14 — Invite links expire after 7 days, edit links ask for the password, a new password ends open invites (#668)

Why: a borrowed phone or stolen cookie could mint a MANAGE link, accept it elsewhere and keep write access after the owner signed out and changed the password; open links never expired.
Decision: expiry is derived (`created_at` + `INVITE_LIFETIME_MS`, no column), compared with a cutoff from the app's clock in the accept's read and its write guard, the landing and Profile. A MANAGE create is step-up (`checksPassword`, `INVITE_LIMIT` = ACCOUNT_LIMIT for edit links only; a view link stays one tap). `createInvite` mints under the user's row lock against the session fingerprint, and `updatePasswordHash` deletes the user's unanswered invites in its revocation statement.
Consequence: no migration, so MANAGE invites minted before this deploy stay valid until their 7 days from `created_at` run out (older ones expired at deploy). Accepted shares are untouched by expiry and by a new password; the confirmation lists them for the owner to revoke.

## 2026-11-14 — HEIC decodes on one worker thread; link import never fetches HEIC; uploads get a per-user budget (#699)

Why: heic-decode ran libheif's WASM inline: a 50 MP photo stalled every request for seconds (and `/health/live` with it), link import let any site make the server decode up to six, and uploads had no per-user limit.
Decision: one `worker_threads` thread (`HeicDecoder`), not a pool and not the cutout's forked child: `terminate()` interrupts WASM, so the deadline needs no process, and a decode's cost is memory, so one at a time. At most 4 queued behind the running one, checked before buffering (a fifth is a 503) and after, so a body still sending holds no place; one 30 s deadline from enqueue covers wait and decode; a timeout, crash or heap OOM is the bad-photo 400 and the next decode gets a fresh thread. The fetcher refuses `image/heic`/`image/heif` and a `fetched` ImageSource is never HEIC. `PHOTO_UPLOAD_LIMIT` (60 a minute per user, pages and API on one checker) on routes marked `photoUpload`; a multipart body elsewhere is a 415.
Consequence: `resourceLimits` bounds the thread's JS heap, not libheif's WASM memory: the 64 MP pixel check stays the memory bound. A burst past four concurrent HEICs gets a retryable 503. The page audit paces its upload steps on the new budget.

## 2026-11-14 — A HEIC decode that ends at its deadline is the busy 503, not the bad-photo 400 (#961)

Why: #699's entry answered a timeout as the bad-photo 400, a permanent verdict on a photo that merely waited behind others (or was slow under load); the 64 MP pixel cap already bounds a hostile file.
Decision: 'timeout' joins 'busy' and 'closed' in `heicBusy` (`heic.ts`): 503 `SERVER_BUSY` with `Retry-After`. Undecodable bytes and a crashed thread stay 400; the byte and pixel caps stay 413/400.
Consequence: supersedes the timeout clause of the #699 entry above.

## 2026-11-14 — A public garment or outfit link is a state: none until Share, gone at Stop sharing (#669)

Why: every garment, outfit and file got a permanent `shareable_id` at insert and `/share` served it with no opt-in, so a link sent once, or collected by a former MANAGE grantee, stayed public for the row's life.
Decision: `garment.shareable_id` and `outfit.shareable_id` are nullable (0064); `setPublicShare` (`src/web/share/queries.ts`) is the one writer, one UPDATE under the owner lock (`coalesce`, so racing taps answer one id; Stop nulls it, a later Share mints a new one). Inserts and clones mint nothing. Garments: owner and MANAGE; outfits: owner. `/share` is a 404 for anything not shared, and `/file/watermark/:id` is keyed by the item's id, not the photo's (`SHARE_PREVIEW_CACHE` 300 s).
Consequence (the kept ids superseded 2026-11-27, #964): existing ids were kept (the issue's migration note), so links already sent keep working and every pre-0064 garment and outfit reads "Shared publicly" until its owner stops it. Stop ends the /share page and the watermark; it does not end a shared outfit's garments' `/file/**` photo URLs a viewer saw (unguessable names, public by design), Open Graph previews other services already fetched, or `file.shareable_id` (no reader now; dropped in #960). API twins: #959.

## 2026-11-14 — A photo's file row is its showing row's owner's, held by composite foreign keys (#703)

Why: before #40 a MANAGE grantee's upload made a `file` row of the grantee's; their account deletion (file rows cascade from the user) emptied the owner's garment and unlinked its bytes. The code handled that (`ownersShowingPhotosOf`, a three-attempt relock) instead of making it impossible. Production's count was not checked (closet_db out of reach).
Decision: 0065 aborts on a photo shown by two owners, gives every photo row to its garment's, selfie's or look's owner, then replaces each single-column photo FK with one composite `(photo_id, owner_id)` to `file (id, created_by_id)` (new unique `file_id_created_by_id_unique`), ON UPDATE NO ACTION; garment's `ON DELETE SET NULL ("photo_id")` is hand-written (drizzle cannot say the column list; plain SET NULL would null owner_id), selfie and inspiration CASCADE. One FK per table, never two beside each other: their RI order is by name/OID, which a restore can flip. No owner lock: `created_by_id` moves no synced field. Account deletion locks only itself.
Consequence: no writer can make the cross-owner row again. drizzle-kit's FK introspection read composite columns unordered and crossed; `patches/drizzle-kit+0.31.11.dev.patch` now pairs them by position, or the drift test fails on these keys.

## 2026-11-14 — Sign out everywhere is a per-user session version; Secure follows the request (#700)

Why: signing out cleared only the browser's cookie; a copied session JWT lived a year, revocable only by a new password. The cookie was never Secure, so it crossed the plain-HTTP twin in clear and production alike.
Decision: `user.session_version` (integer, default 0), carried as the token's `sv` (absent = 0, so the deploy ended nothing) and compared by the resolver in its one statement. Sign out everywhere (password-gated, `ACCOUNT_LIMIT`, web-only) and a new password bump it in their locking UPDATE; one `revokeSignIns` follows both (device tokens and pushes; a password adds agent tokens and invites). The reissued cookie comes from the bump's RETURNING. Rejected: the audit's `sessions_valid_after` vs `iat` (second granularity, and JS's shifted clock against the stored one) and the restore epoch (global). Cookies get `Secure` per request from `request.protocol` (`sessionCookieOptions`).
Consequence: the acting session survives; production is Secure only once `TRUSTED_PROXIES` covers Caddy. Rolling back to an older image revives sessions ended by a bump (it ignores `sv`).

## 2026-11-14 — The coverage guard keys on `RowId` in a body or querystring, not on `ownerId` alone (#704)

Why: `takesId` saw a path parameter or a property literally named `ownerId`, so a new route taking `garmentIds` in its body passed CI with no matrix case; eight such routes had none.
Decision: `RowId` carries a `RESOURCE_ID` symbol key (not a JSON Schema keyword: ajv strict mode refuses `x-` unknowns, and openapi.json stays unchanged); `carriesResourceId` walks properties, items and unions of a route's body and querystring. Such a route needs a matrix case or an EXEMPT reason. TypeBox's Clone and CloneType keep symbol keys.
Consequence: a request's resource id must be `RowId`, never `Type.Integer()`, or the guard cannot see it. Exempt: `POST /outfits/ideas/feedback` (ids only echoed into a redirect), `POST /outfits/ideas/allow` (needs an avoided pair).

## 2026-11-14 — Agent tokens are scoped at mint: read-only by tool list, own-only by the resolver (#701)

Why: every agent token got every tool and acted fully as its user, so a hostile page read through link import could steer writes across the owner's and a MANAGE-shared wardrobe.
Decision: `personal_access_token.read_only` and `own_wardrobe_only` (0067, default false: older tokens keep full power), chosen on Agent Access (read-only unless ticked), never changed after. Read-only is enforced where every tool passes, the per-request tool list (`scopedTools`: only `writes === false`), not the access resolver: most writers (calendar, outfits, wears, trips, Muse) are owner-only and never call it. Own-only is the Actor's `ownWardrobeOnly`, refused in `resolveWardrobeAccess` as an unknown id. A hidden tool's call is the SDK's unknown-tool error, logged by the route.
Consequence: `writes: false` is a security flag; `mcp-statements.spec.ts` holds every read tool to writing nothing a person sees (only the forecast caches and the last-use mark). A scope check in a tool is a smell: the tool list or the resolver owns it.

## 2026-11-14 — Order mail: Authentication-Results scanned whole, DKIM/DMARC only; the owner is an id from the boot (#706)

Why: `split(';')` let a quoted, sender-chosen `smtp.mailfrom` or `header.i` inject `dkim=pass header.d=<owner's domain>`; and `ORDER_MAIL_OWNER` was matched by email per request and poll, so an email change broke the feed and an account taking the old address inherited it.
Decision: `parseAuthenticationResults` is one scanner over quoted strings (escapes) and nested comments that fails closed (null: unterminated quote or comment, stray `)`, a property twice with two values, a header past 16 KB, never cut); DKIM or DMARC named twice with two results is refused; only `dkim=pass header.d=` (aligned) or `dmarc=pass header.from=` (exact) vouches, SPF alone never. The owner is resolved to an id once in `createApp` (a `ConfigError` naming the key when no account has it); routes, ViewContext and the poll compare ids.
Consequence: the owner signs up before setting the token. Two DKIM signatures with one failing are refused (accepted). Playwright runs with the order mail off; the harness inserts its owner before an order-mail boot; the page audit seeds on a boot without it first. A restart after another account took the owner's old address still binds to that account: only a stored id would close it.

## 2026-11-14 — A missing order-mail owner turns the order mail off, never the boot

Why: the owner changing their email or deleting their account in the app made the next deploy refuse to boot (a ConfigError): a whole-app outage from a user action.
Decision: no account for ORDER_MAIL_OWNER logs one OrderMail error naming the key and runs with the order mail off; /health/ready reports the optional `order_mail_owner` check down (OrderMailOwnerWatch). A poll that finds the owner deleted sets the same flag, and later polls return before reading anything.
Consequence: this supersedes the boot refusal in the 706 entry above; the fix is ORDER_MAIL_OWNER set to the account's current email and a redeploy.

## 2026-11-14 — Saved outfits page by id through one reader, with the grid's sentinel (#660)

Why: the Saved tab, the plan page, a trip's add page, list_outfits and the warm list each read every outfit with its garments (65 KB at 26, growing a tile a day); only the API paged, by its own `limit + 1` read.
Decision: `outfitPageSql` (`src/web/outfits/queries.ts`) is the one outfit page reader: newest first, keyset `id < before` (unique, so no tiebreaker), `OUTFIT_PAGE_SIZE` (30) a page, `{ outfits, next }` in the page's own statement. The sentinel is the wardrobe grid's, lifted to `src/web/page-sentinel.tsx` and shared by every paged list. No index: `outfit_owner_id_index` and a top-N sort over the owner's rows suffice at household size.
Consequence: no unpaged outfit list read remains; a new outfit list pages through it. The plan page is 2 statements (3 before). Later pages are not warmed: offline the scroll ends where the cache does, with the offline banner.

## 2026-11-14 — Single-column owner indexes dropped; the weather caches pruned nightly (#709)

Why: `outfit_`, `garment_wear_` and `week_plan_owner_id_index` duplicated the leading column of their `(owner_id, revision)` index (0051) and cost a write each; `weather_forecast`/`weather_normals` grew a row per rounded cell a phone ever visited.
Decision: 0068 drops the three (EXPLAIN on 60k outfits and 100k wears: the owner lookups and the cascade use the `(owner_id, ...)` indexes, the outfit page walks `outfit_pkey` with or without the old index, so #660's "no index" holds). `pruneWeatherCaches` (nightly `weather_prune`) deletes rows unused by any home, here or trip location and last attempted over 30 days ago.
Consequence: matched on coordinates, not zone (a pre-#678 trip has none); a location in use is never pruned. Rollback of 0068 is `CREATE INDEX ... (owner_id)` for the three.

## 2026-11-14 — Sign-in's per-account budget covers both doors; device tokens idle out; the test push is limited (#705)

Why: SIGN_IN_ACCOUNT_LIMIT guarded only the API, so distributed guessing through the login form was uncapped per account; a device token from a sold phone worked forever; `/push/test` could be looped into throttling the VAPID identity.
Decision: one `createSignInLimits` pair (address, account) in webPlugin, applied by one `signInGuards` both doors spread; every attempt counts (a 429 tells a guesser nothing), so a guesser holds an account shut only while guessing, at most a minute after. A device token unused for 90 days (`last_used_at`, else `created_at`) is refused as revoked on the row `authenticateToken` already reads: no statement, no refusal kind, the bearer gate's 401. Agent tokens never idle out (monthly agents; minted behind the password, scoped). `PUSH_TEST_LIMIT` is 3 a minute per user, answered as the button's own 200 fragment, not a 429 or a toast: nothing failed.
Consequence: `created_at` is now stamped from the app's clock at mint (the clock-shift tiers would idle out every new token against the column's `now()`). A spec signing one account in more than 5 times a minute, at either door, gets a 429.

## 2026-11-14 — Idempotent creates share one helper and store the client id (#717)

Why: `brand_size`, `capsule` and `trip` had a `client_id` column and unique constraint, but their API creates only logged the id: a retried create after a lost 201 was a 400 (taken brand, taken capsule name) or a duplicate trip. Outfits and calendar entries do not need it: their own key (a garment set, an outfit on a day) already makes a retry a 200.
Decision: `createOnce` (`src/db/create-once.ts`): insert with `on conflict (owner, client_id) do nothing`, else find the first row, CL410 is `gone` (410). Garments, brand sizes, capsules and trips use it; the retry's body is ignored. A different client id for a taken name is still the 400. Outfits, picks and entries keep logging the id (a delete-then-retry recreates them; accepted).
Consequence: a new create of a synced root uses `createOnce`; `api-idempotent-creates.spec.ts` gains a row.

## 2026-11-14 — Pages carry a weak ETag; the warm revalidates; the garment page names no server today (#708)

Why: the daily warm re-downloaded every warmed page in full (~3 MB a device a day); the server sent no validator, and the garment page changed every day anyway (`data-outbox-day`, the `wear:<id>:<day>` key, "last worn yesterday", Wore today's state), so a validator alone would have saved nothing on the warm's 24 h refetch.
Decision: `renderPage` (GET/HEAD, 200) sends `W/"<sha256(account, body)>"`, weak because compress shares one tag over three encodings; a matching GET is a bodiless 304 with every page header, a HEAD keeps its 200 (Fastify's HEAD route writes `Content-Length: 0`). Fragments, errors and posts carry none. The worker's `PageRefresh` sends a copy's tag only for the cache's owner and on a confirming 304 stores the same body with the 304's headers (RFC 9111 4.3.4), deleting it if they now say no-store. The garment page's day text is a `<time data-day-label>` worded against the page's day (a live answer's `data-as-of-day`, the stamp's, else the load's); Wore today's state comes from `data-worn-on`/`data-worn-by` judged on the tap's day (the write is idempotent), so only a live answer of another day refuses a tap. The outfit page's Plan day is set by the script too.
Consequence: the caps rose to 500 garments and 250 outfits. A 304 still runs the handler: it saves bytes, not statements. Next week and trips still name today and download daily. Before the script runs, a day reads "Sep 29, 2025" and Wore today shows briefly. Judging Wore today on the page's day refused every tap without a worker (the HTTP twin): never tie a queueable write to the copy's stamp.

## 2026-11-14 — MCP tools project the API's resource mappers (#711)

Why: `garmentOut`, get_trip, the outfit, calendar and capsule tools each re-mapped what `*-resource.ts` already mapped; the shapes had drifted (a packing garment's and an extra's fields, `care.washedAt`), so Muse read a different wardrobe than a client syncs.
Decision: each entity's mapper returns a record with its nulls kept; the API sends it through `asResource(Schema, record)`, a tool through `project(record, Schema, X_FOR_MCP, own)`; both shape it by the resource's schema (its keys at every level; the API drops an undeclared null, MCP keeps it), so an internal column can reach neither and a declared `Nullable` stays. A blanket deep null strip (the first cut) would have dropped a declared null and turned a Date into `{}`. A projection is `Projection<Record>`: every field `keep`, `omit` or `own`, so a new field is a type error until decided; `projections.spec.ts` holds each to its schema. No URLs for an agent, `agent` stays the bare name, MCP keeps its nulls and its old names (`tripOutfitId`, list_trips' `outfits`).
Consequence: the garment tools read `garmentContext` (the page's and the API's one statement; a wishlist item no longer carries a `care` block). Renames are `omit` plus an `own` key; `get_wardrobe` and `list_wishlist` have no API resource of their shape and still map by hand.

## 2026-11-14 — Two page-audit baselines, demo and scale, and the threshold a page is held to (#707)

Why: every number came from Theo's 83 garments and 13 weeks, so what grows (Saved, the generator, insights, the strips) was never timed at the 0.1 target, and the baseline predated half the app.
Decision: `scale` (src/seed/scale.ts) is Theo grown by a generator over demo's bible (500 garments, 1,000 outfits, 1,095 days), not a second bible; `audit:pages --persona demo|scale` writes `docs/perf/baseline.json` and `baseline-scale.json`, a report names its persona and a compare across personas is refused. `make perf-compare` runs both against theirs. A page or fragment read at scale is over the threshold at a p50 above 50 ms, more than 15 statements, or a body above 256 KB (docs/perf/README.md).
Consequence: a page over it is a finding for the owner, not a failing gate (times are one box's, counts and bytes are exact). `--persona all` never seeds scale: it is for the audit and local checks, never production. Regenerate both baselines in the PR that moves them.

## 2026-11-14 — The changes feed declares its coverage; the week template is a stamp, outfit rules the profile's child (#716)

Why: the week template's trigger stamped `user.week_template_revision` and nothing read it; a rule write moved no revision; which screens a client could keep offline was learnt by trial.
Decision: `READ_COVERAGE` (`src/web/sync/coverage.ts`) sorts every `/api/v1` GET into feed-backed or online only, rendered into `listChanges` and held to `openapi.json` by `coverage.spec.ts`. The template is a `SYNC_STAMPS` entry read from the user row, one per user, sent empty at revision 0 when never set (the client never guesses "absent"), never tombstoned. `outfit_rule` is a `SYNC_CHILDREN` row of `style_profile` with `createsParent` (0069's `closet_sync_touch_or_create` inserts a missing profile row), so every writer (page, API, garment cascade, psql) stamps it; the feed's profile carries the rules without their garment-named words.
Consequence: rule writers take the owner lock (the previous image's unlocked rule writes are a 500 until the swap). The stamp's coverage bit 410s every cursor once: a full re-sync after deploy. Every full sync now opens with the user's `weekTemplate`.

## 2026-11-14 — The "features never share pages" rule is lint; API modules import no view (#718)

Why: the rule was prose, and four pages were drawn across features while three API modules took wire schemas from `.tsx` files (`place-picker.tsx`, `garment-form.tsx`, `outfit-list.tsx`). `PostForm`, every feature's, lived in `auth/`.
Decision: no intra-web layers (layers.conf keeps `src/web` one layer). Two ESLint rules, `scripts/lint/web-imports.mjs`, resolve imports on disk: a page or routes module only by its own feature and web/plugin.ts, and API, resource, sync and MCP modules import no `.tsx` but `errors.tsx`. A first version as ~200 guards.conf lines (the guard kit judges one module per rule) was dropped: it missed files by name and needed a line per new view. `PostForm` moved to `src/web/form.tsx`, the place schemas to `weather/place-input.ts`, `formAudience` to `garment-input.ts`, the outfit list's constants to `outfit-list.ts`.
Consequence: direct imports only (a re-exported view is not followed). The four existing cross-feature page imports carry an `eslint-disable-next-line` with their reason. `no-restricted-imports` cannot express it (specifiers have no extension); eslint-plugin-import is not installed.

## 2026-11-14 — Styling windows each row around its garment; the generator draws less of each base, not from a cursor (#996)

Why: at 500 garments "Edit an outfit", "Style this" and Shuffle sent 315 to 411 KB (the strip ran from a role's newest to its deepest choice), and Ideas page 50 took 50 ms, 35 of them judging every layer of every base in its full rotation order.
Decision: `roleWindowsSql` reads a role's first page and a page either side of each chosen garment; a deep window gets a leading sentinel (`GET /styling/garments?after=`) and snap-strip.js keeps the chosen item in place when a page lands before it (the strip's new contract). The generator scores each kind of layer once per base and draws the rotation order only until the best passing layer turns up, which gives the pinned output exactly. A resume cursor was rejected: a page past what fits needs every draw judged (the near misses are sorted), and the sentinel, API and MCP would each have carried it.
Consequence: a score input that reads more of a layer joins `layerKinds`' key. The anchor is put back at `htmx:afterSwap`, never `htmx:load` (after htmx's settle delay, too late), and a newer page arriving mid-scroll waits for `scrollend`, so the instant scroll back never cuts a fling short.

## 2026-11-14 — Section tabs are one nav, one look, readable (#726)

**Why:** `LinkTabs` took its class from callers (underline on Wardrobe, boxed on Outfits and Calendar, left edges 8 px apart), daisyUI dimmed inactive tabs to 3.4-4:1, and `role=tablist` promised a widget the links are not.
**Decision:** `LinkTabs` renders `<nav class="tabs tabs-border mb-4 px-4" aria-label>` with `aria-current="page"` and takes no class; `main.css` (`@layer utilities`) sets the inactive `.tabs-border > a.tab` to `--color-muted`. A bar needs a `label` (distinct where a page has two: Saved's list tabs). `PageSentinel` is presentational inside a listbox strip (`inListbox`) and elsewhere is a bare spinner (`aria-hidden`, no live region: `#toast-host` is the one polite region).
**Consequence:** `test/support/tab-contrast.ts` (called from `screenshots.spec.ts`' `shot`, light and dark) asserts 4.5:1 on every inactive tab. `LinkTabs` owns the spacing (`mb-4 px-4`) once for every bar; callers add no wrapper.

## 2026-11-14 — One copy voice, held by a spec over lang.json (#729)

**Why:** upstream's Title Case, "Login"/"Logout" and three meanings each of Style and Closet made the app read as two products.
**Decision:** sentence case; Sign in / Sign out / Create account; Wardrobe is the section and what is shared, Closet the garments you own (as against the wishlist), "All garments" the unscoped capsule scope, Styling the composer, Style profile the taste profile (`docs/conventions.md#copy`). The nouns follow the nav and the sharing copy; "closet" stays in running prose about what you own.
**Consequence:** `src/i18n/copy-voice.spec.ts` fails a Title Case label outside its proper-noun allowlist and any Login/Logout/Register. The garment form shows a category through its label (`Tops`), and the server still stores it lower case.

## 2026-11-14 — An operation logs once, in its domain action, as an op with fields (#712)

Why: each door formatted the same outcome by hand (`Trip 5 outfit 9 worn by user 2 ...; API`, `(MCP)`), so a Loki query for one operation needed three patterns, the ids sat in prose, and a new door meant a new template.
Decision: `Actor` carries `surface` (`actorOf(request)` from `surfaceOf`, `actorOf(ctx)` `mcp`); a write action takes `{ db, logger }` (`ActionDeps`) and ends with `logOp` (`src/web/op-log.ts`): `{ op, userId, surface, ...ids }`, the op its message, named `<entity>[.<part>].<past participle>`, a no-op the same op with `changed: false`. Trips and calendar converted; a replay is the queued-write hook's own line. A `logger` on the Actor was rejected: it is identity, spec'd with `toEqual`, and built where no logger is.
Consequence: `guards.conf [op-logs]` bans `logger.info` in `api-routes.ts` and `mcp/tools`, 21 files and 81 calls in its shrink-only `known` lines, converted by the recipe in docs/conventions.md#logging. Specs read `t.logs.ops(op)`.

## 2026-11-14 — The recap opens on a year worth recapping; price is per piece (#733)

**Why:** on January 1 the Year in review opened on the new year's empty state; and the demo's socks row held the 6-pack's price ($105) in a field that insights multiplies by quantity, overstating Theo's closet by $525.
**Decision:** `GET /wardrobe/recap` without `?year=` reads this year, and only if it has fewer than `RECAP_MIN_WEARS` one more statement for the latest earlier year that has enough (`readDefaultRecap`); an explicit `?year=` and the API keep their year. `price` stays per piece (insights' `totalCost` was right); the bible row is $17.50, and the garment form labels the field "Price per piece" when quantity > 1 (server-rendered from the saved quantity).
**Consequence:** the scale persona, derived from the demo bible, has a closet value $525 lower per demo-derived copy; its committed baselines were not regenerated here.

## 2026-11-14 — The worker forgets expiration rows with a cache; a 204 or 200 is ours only with our header (#731)

Why: `caches.delete` left every URL an account loaded in Workbox's `workbox-expiration` IndexedDB after a sign-out; a quota purge took `/offline.html` until the next drop; on the plain-HTTP twin a captive portal's 204 deleted queued wears as saved and its 200 showed the app online.
Decision: every whole-cache delete is the worker's `deleteCacheAndMetadata` (`CacheExpiration.delete()`, not the plugin's method, which forgets only caches it touched since the worker started: a cold drop would forget nothing). The first page stored into a cache with no owner re-warms a missing offline page (`ensureOfflinePage`), simpler than a separate cache, which would need its own owner check and activation refresh. A replay's 204 is saved only with `X-Closet-Outcome` (else retried as unreachable); the heartbeat is online only with `/health/live`'s `X-Closet-Live: up` (`public/js/live-answer.js`).
Consequence: per-URL deletes (a gone page; a photo whose write raced a drop, `imageStore`) still leave their row: Workbox has no public per-URL forget; the rows age out under maxEntries. A rollback to a server without the live header shows the app offline until its worker activates; queued writes wait, none is lost.

## 2026-11-14 — A session cache's drop deletes rows, the cache, then rows again (#1019)

**Why:** the cache and its `workbox-expiration` rows are two non-atomic deletes, so a store between them leaves a row with no entry, whichever the order (review of #1017). A gate holding stores off during a drop was tried and withdrawn: it refused the page that had just claimed the cache and could wait forever on a token.
**Decision:** `deleteCacheAndMetadata` deletes the rows, the cache, then the rows again; the second pass sweeps a row written in the window. Which stores may happen at all stays with the generation and owner checks (`pageStore`'s claim, `imageStore`).
**Consequence:** a store after the last step leaves an entry and its row together in a fresh cache, never a lone row; no store/drop locking exists to maintain.

## 2026-11-14 — Large text is read from a container query in rem (#730)

Why: a media query ignores `html { font-size }`, so the dock could not tell 200% text from 100%.
Decision: `.dock` is an inline-size container below lg and `@container dock (width < 22rem)` hides its labels (sr-only); rem in a container query follows the root font.
Consequence: the 22rem threshold is five labels at text-xs; a new dock tab means rechecking it.

## 2026-11-14 — The op-log conversion finished: every feature's writes log in their actions (#712)

Why: #1011 converted trips and calendar and left 21 files on the guard's `known` list.
Decision: auth tokens, capsules, clash pairs, looks, outfits (create, update, share, delete, reaction, Muse's proposal), Muse's needs, picks and rounds, wishlist decisions and purchases, sizes, style, wears and washes, the week plan, Today's Wear this, garments (create, clone, edit, condition, tags, share, status, delete, copies, bulk, cutouts, repairs) and the weather settings each log one `logOp` line from an action file beside them; the page routes, API routes and MCP tools log no success. The `known` list is empty.
Consequence: a read that logged (the changes feed's dropped wardrobes, get_suggestion_feedback) is a debug line; a rule held already (`outfit.rule.added`) and an API retry log `changed: false`, but a tagging card left alone logs nothing. The creation sentences of link import and a photo's bytes-and-rows lines (`writes.ts`, `link-import/save.ts`) stay, outside the guard's globs.

## 2026-11-14 — Wardrobe chrome is one chip row; Styling rows share one tile size from lg (#732)

Why: six rows of chrome (weather line, a banner per prompt) put the first garment ~300 px down at 390 px; the accessory strips used a smaller tile and different spacers than the garment strips at lg.
Decision: the closet drops the weather line (it has no job there) and shows "N photos to add", "N to tag", "N to wash" as chips in one row (`Prompts`); `small` strips are `w-40` with `roomy`'s spacers from lg. A shared wardrobe was already titled with its owner's name.
Consequence: strips still centre their choice, so their first tile sits half a column in; starting at the column edge needs the observer's choice line (`rootMargin`, `centre()`) to move with the breakpoint and was not done.

## 2026-11-14 — Profile is an index; each setting is its own page (#728)

Why: Profile at 390 px was ten sections in 3,600 px, Your week's lone Save sat among autosaving neighbours, and Sign out lay past every form; Insights listed every unworn garment inline (7,200 px).
Decision: Profile is Account, a `SettingsRow` per setting (label, summary, chevron), Export and Sign out. Sharing, Weather, Your week, Notifications and Devices moved whole to `/auth/profile/{sharing,weather,week,notifications}` and `/auth/devices` (`SettingsPage`), owned by their features (weather and notifications 404 with their flag off); every form posts where it did. A row keeps its section's id, so an old `/auth/profile#sharing` lands on the row that opens the page: a fragment never reaches the server, and a script hop would be script navigation. Insights shows five rows per garment list; the unworn list's "See all" is `/wardrobe/insights/unworn`.
Consequence: the settings' one-shot flags moved to their pages (`/auth/profile/week?saved=1`, `/auth/profile/sharing?shareError=`, `/auth/devices?revoked=`); sign-in may return to one segment under Profile (`PROFILE_PAGE`). None is warmed (`offline-warm.md`): their writes are online only.

## 2026-11-14 — A synced page fetches its own server copy, conditionally; Discard leaves a tombstone (#900)

Why: the worker's `PAGES_RENEWED` reached only pages it had cached, controlled and could refetch, so an uncontrolled page (the HTTP twin), an uncached one or a stopped walk kept stale counts; a synced tick's counter fell back to the page-load number.
Decision: after a drain saves, each tab whose page shows a saved path (`showsSyncedWrite`, told on the outbox channel) dispatches `outbox:synced`, and `freshness.js`, now started on every PWA page with or without a worker, fetches the page itself with `If-None-Match` of the tag on screen (the page's ETag, repeated as a `Server-Timing` `etag` entry for the document's script): a 304 is current, only a 200 with another tag is offered; one fetch per page wins (`latestOnly`). `PAGES_RENEWED` is gone. A region's end is read from the store alone (`regionEnd`): Discard writes a `discarded` tombstone in the record's place, so no tab, whatever the order of its read and the channel's message, takes a discard for a save (a channel `reverted` message raced its refresh); tombstones are pruned at load after a day.
Consequence: with `PWA_ENABLED` off nothing takes the server's copy after a sync (no freshness.js); a fragment display has no tag, so any copy after a sync is newer there. Tabs of an older build list a tombstone as a failure until dismissed.

## 2026-11-14 — One Card, two variants, no shadows outside floating layers (#727)

Why: the theme doc said flat, but ~20 sites composed `card bg-base-100 shadow-sm`, Profile's sections were `base-200` fills (so a cutout inside lost its plinth, which is `base-200`) and the Muse cards were hairline-bordered: three treatments, so Today, Profile and Wishlist read as different apps.
Decision: `src/web/card.tsx`: `Card` (and `cardClass` for an element it cannot be, a `PostForm` or a `label`) with `content` (hairline `border-base-300` on `base-100`: what a page shows, and anything a cutout sits on) and `inset` (`base-200`: an inset form panel, never behind a cutout). ESLint's `no-restricted-syntax` refuses any `shadow-` class string unless it also names `dropdown-content`, an `alert` (a toast) or a sheet's dialog box (daisyUI's modal box class). Insights' own `Card` is now `InsightCard`.
Consequence: a new card is `Card`; a shadow elsewhere fails lint (`public/js/toast.js` builds its alert in script, outside the rule). The Profile sections and trip outfit cards moved from `base-200` to `content`.

## 2026-11-14 — The storage probe never lists a directory; the boot sweeps its leftovers (#855, #901)

Why: each 5 s window's probe ran a readdir of DATA_PATH and MODELS_PATH to remove its stale files; on a large NFS share that listing alone could outlast the 3 s bound and flap readiness, and a stale file it could not rm made storage read down though a write would succeed (#856).
Decision: `probeWritable` is a mkdir, its own named write and its unlink, nothing else. A hung write unlinks once it settles, so only a dead process leaves a file; `sweepProbeLeftovers` removes every `.write-probe-` file once per boot (main.ts, both directories), best effort: a failure is a warn line, never a refusal or a verdict.
Consequence: a file left by a write that never settles stays until the next boot (4 KB, a dotfile: reconciliation and `/file/**` never see it). The nightly run does not sweep: it never touches MODELS_PATH.

## 2026-11-14 — An unmarked DATA_PATH gets the paired id only by coverage (#850, #851)

Why: the marker was written with a fresh id before the pairing, so a claim that lost the pairing race left a marker its database refused forever (#851); and with an empty `file` table a bare mountpoint was marked with the paired id, so the real share mounted over it later passed as the claimed one and the uploads made meanwhile vanished unseen (#850).
Decision: an unpaired database is paired after its marker is written, never before (a pairing whose marker write failed left an id no marker carries, and the rule below refused every boot after: PR #1046's review): the marker gets a fresh id exclusively, EEXIST pairs with the winner's, and a claim whose pairing loses to another share withdraws its own marker and marks as beside the winner; a marker beside an unpaired database is adopted, so every crash point heals at the next boot. The paired id goes only to a directory holding 90% of the rows' sets; an empty table beside a paired database is refused with APP_ENV production (`absent`) and marked with a fresh id elsewhere (worktrees on one database), whose claim then warns as any mismatch.
Consequence: a production database paired with a share but holding no photos cannot start on new, empty storage by itself: the operator re-adopts by hand and re-pairs (`docs/operations.md#photo-storage-marker`).

## 2026-11-14 — A trash restore that went live is finished, never refused (#841)

Why: a restore whose links all landed but whose trash names could not be removed rejected and logged "rolled back, the trash keeps it", while the set was live; a retry was then refused as "storage already holds a photo set", so only hand work could clear the trash. A failing rollback unlink replaced the original error the same way.
Decision: a live name with the same dev+ino as its trash file is restored, not a conflict (`liveFromTrash`, `linkBack` on EEXIST). Once every file is live, letting go of the trash is best effort (`leftInTrash`, a warn line, exit 0); a rollback that cannot unlink throws `RestoreFailed` with `stranded`, and the log says "rolled back" only when nothing is.
Consequence: running `--restore-from-trash` again always finishes a partial restore; a different live photo of the name is still refused.

## 2026-11-16 — The boot's probe sweep never blocks listen (#1048)

Why: the sweep's readdir of MODELS_PATH ran before listen, so a stalled models share hung the whole boot, where it should only show `storage` down on /health/ready.
Decision: `sweepLeftoversInBackground` runs after `serve()` is listening, unawaited, each directory bounded by `STORAGE_PROBE_TIMEOUT_MS` (the readiness probe's 3 s, now exported from `src/storage-probe.ts`) and logging one structured line (removed, failed with a code, or timed out). The DATA_PATH writable check stays before listen.
Consequence: a probe file may outlive a boot by up to the bound; a timed-out readdir keeps its libuv thread until the share answers.

## 2026-11-16 — The probe sweep is a step of the probe, not a second operation (#1074, #1075)

Why: a separate boot sweep competed with the readiness probe for each share's single-flight: a probe arriving mid-readdir answered TIMEOUT at once (#1074), and a sweep meeting a probe was skipped for the boot (#1075). Third review round on the same collision.
Decision: `probeWritable` sweeps `.closet-probe` itself, once per process per directory (mkdir, list, remove leftovers, then write and unlink), inside the check's flight and 3 s bound. Flights are a join map in `createStorageCheck`; `sweepLeftoversInBackground`, `tryStart`, `storageFlights` and the late-outcome log are deleted.
Consequence: a caller waits for an in-flight probe up to its own bound and never answers TIMEOUT early; a held list times the run out at the deadline and the next run retries the sweep. DATA_PATH's boot probe now also sweeps before listen (a list of one small directory, on a share the probe already writes).

## 2026-11-16 — The desktop layout is a named system, not per-page lg: patches

Why: at 1440 px most pages were phone columns centred on the screen (detail pages 512 px wide, idea carousels centred in half the width, bottom bars across the viewport), and every desktop fix so far was a page's own `lg:` classes (193 in `src/web`).
Decision: `docs/plans/2026-11-16-desktop-layout.md`, approved with every recommendation. One breakpoint (`lg`) plus auto-fill density. `PageShell` with named layouts (`single`, `split`, `panel`, `facets`, `index`) as CSS grid areas. Profile in the rail and section tabs in the app bar. `Sheet` with a desktop placement per kind (Wardrobe filters docked). `ActionBar` sticky in its column. `SnapStrip` desktop modes (`strip`, `row`, `grid`; Styling keeps `strip`). `/` is the one shortcut.
Consequence: the phone at 390 px is unchanged. A page file carries no layout `lg:` classes (a shrink-only count, slice D8), and `<main` lives only in `page-shell.tsx`.

## 2026-11-16 — An HttpError's message is a catalog key; the catalog has no dead keys (#734)

Why: 40 refusals were English literals beside 30 that used `t()`, worded differently per site and invisible to a copy review; the catalog and the export surface kept what retired features left (27 dead keys, 55 exports nothing imported).
Decision: `refusal.*` (and `api.*`) in `lang.json` hold every message; ESLint's `no-restricted-syntax` refuses a string or template literal as `new HttpError`'s second argument (specs exempt: fixtures). `src/i18n/unused-keys.spec.ts` fails on a key no source names, a family built at runtime being a declared prefix (checked against the code). `reasonLed` (`link-import/import.ts`) is the one place a machine word leads the copy (`blocked-by-site: ...`). Knip's unused exports were narrowed.
Consequence: knip does not follow `views/assets/src-sw.ts`'s imports (it flagged `WARM_USAGE_BUDGET_BYTES`, `serverUnavailable`, `clearFragments`): `npm run typecheck` is the check after narrowing an export. 8 findings are used nowhere, not even in their file (`isKept`, `instantNote`, `WARM_MAX_AGE_MS`, test support helpers, `UndoStore`): left, for a dead-code pass.

## 2026-11-16 — The db tier's headroom: validators compiled once per process (#724)

Why: `make ci-db` ran 113-182 s on the Mac (135 s measured) against 110 s. Per-file timing put 117 of 375 worker-seconds in `app.ready()` (every route's ajv validators compiled afresh for each of ~185 boots).
Decision: `sharedValidators` (`src/web/schema-validators.ts`) is Fastify's own ajv factory with each compiled validator kept per process, keyed by externals, ajv options, part and schema JSON; createApp's `schemaController` and the API scope's `jsonApiValidator` use it. A first attempt also built the authorization matrix's successful-write fixtures from only the parts a request reads; dropped: a write that touches rows the request never names (bulk, replan, cascade) then leaked state between cases, and a garment delete acted on an unlinked garment, so the cascade paths went unproved. The matrix is the proof of authorization; its full fixture per write stays.
Consequence: serializers (fast-json-stringify) still compile per boot: caching them needs `@fastify/fast-json-stringify-compiler` as a direct dependency.

## 2026-11-16 — Grid columns live in columns.ts; galleries auto-fill from lg (#1064)

Why: desktop density was the phone's scaled up (six 200 px garment tiles at 1440, a 1900 px month), and 19 `grid-cols-*` were spelled by hand across 14 page files, so a count could not change in one place.
Decision: every grid's and CSS columns' count is a named constant in `src/web/layout/columns.ts`; ESLint (`no-restricted-syntax`, `COLUMN_STEPS`) refuses `grid-cols-*`/`columns-*` anywhere else, `collage.tsx` and `month-page.tsx` included (the issue allowed them; neither needs a count). The galleries keep their phone counts and from lg auto-fill `minmax(var(--tile-*), 1fr)`, the minimums plain `:root` properties beside `--container-page-*` (`--tile-garment` 8.75rem, not the design's 9.5rem, which fits seven at 1440 and five at 1024; 8.75rem gives the eight it promised and keeps six at 1024). `OutfitCollage` gains its desktop step per size: `cell` (the week card, about 150 px tall) and a new `month` (the phone's `cell`, about 80 px from lg, under a one-line date row).
Consequence: no `xl:grid-cols` remains (Insights' `CARD_COLUMNS` keeps `xl:columns-3`, as §3.6 says); 1024, 1440 and 1920 differ only in how many tiles fit. `IDEA_GRID` and `CARD_GRID` are named but unadopted until D7/D12/D13. The phone at 390 px is pixel-identical (#1064's diff).

## 2026-11-16 — PageShell owns the page frame; regions are its, padding is the regions' (#1059)

Why: 18 pages assembled `Layout`, `AppBar`, `PageMain` and `Dock` by hand, each with its own `p-4 pt-20 pb-24` variant, so no page could gain a second column without a page-level `lg:` patch.
Decision: `PageShell` (`src/web/layout/page-shell.tsx`) renders the frame; `<main class="page-shell" data-layout>` holds a body region (always a `div.page-body`, so every layout has one shape) and, per layout, an aside in DOM order = desktop order. Offsets are CSS in `main.css` (`.page-shell`, `@layer components`): `--app-bar-h` above, `--spacing-dock` + 2rem below (only the gutter at the rail); the gutter sits on each region (`data-gutter` page/bleed/flush), so a tab row between the bar and the regions stays flush. Sheets and toasts are `overlays`, after `<main>`. `PageMain`/`PageColumn` are folded in and gone. **The swap target is a region, never a page-chosen id**: each region's id is the shell's, `<name>-body` / `<name>-aside` (`regionId`), so when D9 docks filters in `facets`' aside and D5 moves the select bar to an action bar, a fragment swaps the region it owns or goes out of band; the Wardrobe's `#wardrobe-main` became `#wardrobe-body`. Only `single` takes a `width` (the others' frame is wide, in `main.css`, so a split cannot sit inside 40rem); the body takes a named `gap`, never a class.
Consequence: phone pixels are unchanged except the error page (its `EmptyState` now sits below the bar's offset) and select mode's foot (the frame leaves `--action-bar-h` under the last row while a `fixed bottom-dock` bar shows, in the scroll-padding rule's own selector). Desktop pages end with 2rem below, not 6rem. A `<main>` outside page-shell.tsx is guards.conf `@page-main` debt (`known`, shrink-only) until D2 moves it.

## 2026-11-16 — Guards that enumerate bad shapes become allowlists (#1093-#1095)

**Why:** #1092 refused literals, templates and concatenations in an HttpError message with ESLint selectors, and the validator cache key with a deny-list; review kept finding another shape (conditionals, `??`, class expressions, `errors.HttpError`, grandchildren; a format function in ajv options).
**Decision:** HttpError's message parameter is `Translated` (`src/web/i18n.ts`), which only `t()` and `joinCopy()` return, so every subclass and expression form fails the typecheck; the ESLint rule is gone and `errors.spec.tsx` holds the `@ts-expect-error` cases. `sharedValidators` throws on any non-JSON-plain `customOptions` value, naming its path.
**Consequence:** a new message is a `lang.json` key (`FieldErrors` and the form readers carry `Translated` too); specs cast their fixtures `as Translated`.

## 2026-11-16 — Translated is made only by t(), joinCopy() and errors.tsx (#1098)

Why: #1097 typed HttpError's message as `Translated`, but `reasonLed(reason: string, message: string)` and `joinCopy` callers could still launder English through format-only keys (`linkImport.REASON_LED`, `refusal.form.fieldErrors`).
Decision: a function returning `Translated` takes `Translated` for its text parts (`reasonLed`'s reason is a refusal word); the MCP form refusal joins its field messages with `joinCopy`. ESLint refuses `as Translated` outside `src/web/i18n.ts` and `src/web/errors.tsx`; specs are exempt (they forge copy to test the handler).
Consequence: `t()` params stay `string`, so a format-only key can still be handed a raw string directly; a new helper wrapping one takes `Translated`.

## 2026-11-16 — Section tabs are the app bar's; Profile is the rail's foot (#1061)

Why: each tab page drew its section's `LinkTabs` inside its own `<main>` width, so the row jumped between siblings (Week at x=164, Trips centred at 548 at 1440), and Profile, a place, was an avatar in every bar.
Decision: `AppBar` takes `tabs: LinkTabsProps` from one builder per section (`wardrobeBar`, `calendarTabs`, `outfitTabs`); `PageShell`'s `tabs` and its `"tabs tabs"` grid row are gone. Below lg the tabs are the header's second row (flex wrap, `order`), `:root:has(.app-bar-tabs)` growing `--app-bar-h` by `--app-bar-tabs-h`, so every offset follows; from lg inline after the title. CSS only. Rows sticking under the bar use `top-bar` (`--spacing-bar`), not `top-16`. The dock gains Profile (`hidden lg:flex mt-auto`), the bar's avatar is `lg:hidden` (owner decision 1).
Consequence: the phone is not pixel-identical on tabbed pages, and cannot be: the sections differed (Wardrobe's row flush under the bar, the Calendar's and Outfits' 1rem lower and 1rem further in). Now the row sits flush under the title row everywhere, the bar's border under it, and content starts 1rem below the bar like on every other page, so tabbed pages are 16 px shorter at the top.

## 2026-11-16 — One Sheet places every dialog; confirm-sheet.js opens them all (#1062)

Why: nine hand-written `modal modal-bottom sm:modal-middle` dialogs each chose their own desktop look (always a centred modal) and opened through an inline `showModal()`, so focus never came back to a tapped trigger in Safari and nothing could anchor a menu.
Decision: `Sheet` (`src/web/layout/sheet.tsx`) owns the dialog, the box and the backdrop, placed by `kind`: a bottom sheet below lg; from lg `choice` centred, `form` a right panel (`modal-end`), `menu` under its trigger (anchor positioning under `@supports`, `position: fixed`, since an anchor outside the dialog is valid only for a viewport-based box). Openers spread `sheetOpener(id)`; `public/js/confirm-sheet.js` gained `openSheet` (anchor, Tab kept inside, focus back to the trigger) rather than a second module, as the confirmation already needed both. Headings stay the content's and `gap` keeps each box's old flow, so the phone is pixel-identical.
Consequence: guards.conf `@sheet` refuses daisyUI's modal box class and the placement classes outside `sheet.tsx`; the mask editor and a selfie's dialog (centred on the phone too) are its `known` lines. Evening out the sheets' headings and feet is a phone change of its own. D9 adds the docked `filters` kind on `data-sheet`.

## 2026-11-16 — D2: every page is on PageShell; `centred` and `meta` are its two additions (#1060)

Why: 20 files wrote their own `<main>`, bar offset and `max-w-lg mx-auto`. Seventeen fit the shell as it was (`single`, `narrow`; toasts and strip flags are `overlays`; recap's `data-year/from/to` test hooks moved to `#recap-range`, as the shell puts no attribute on `<main>`). Three could not: sign-in, register, the invite landing and the offline page are centred frames, and the share page and About carry their own link preview.
Decision: `PageShell` gains the `centred` layout (one column centred between the bar and the dock, from the top once taller; defined once in `main.css`; `AccountShell` is its preset, as `FormPage` is of `single`) and `meta` (`PageMeta`, `Layout`'s og fields, passed straight through). Capsules, Laundry and the trips list moved with `bar.tabs` once D3 (#1061) had put the tabs in the bar. The plan page and the trips list are `narrow` although §4 gives them `wide`: their wide look is a grid (D12, D13), and one 80rem column is worse than the column.
Consequence: `guards.page-main.known` is empty. Phones are unchanged except the tokens page, which never had a dock and now shows the one every signed-in settings page has, and the two pages `centred` unifies: the invite landing (it centred in 80vh, now in the room between bar and dock, as sign in does) and the offline page (centred 0.5rem higher: it had equal 5rem padding, the shared frame leaves the dock's 6rem below).

## 2026-11-16 — Correction: the mask editor and a selfie's dialog are on Sheet's `dialog` kind (#1107)

Why: the entry "One Sheet places every dialog" (2026-11-16, #1062) says they are `@sheet`'s `known` lines. They are not: both moved onto `Sheet`'s `dialog` kind (centred at every size, `boxClass` for its own width), and `[sheet]` in guards.conf has no `known` lines.
Decision: read that entry's last sentence as "the mask editor and a selfie's dialog are Sheet's `dialog` kind; `@sheet` has no `known` lines". The log is append-only, so the entry stays as written.
Consequence: none for code; `src/web/layout/AGENTS.md` already said so.

## 2026-11-16 — Every placeholder has a kind; forged copy is judged by type (#1100)

Why: after #1098, `t()` took every parameter as `string`, so any key (`linkImport.REASON_LED`, "Breaks: {rule}") wrapped raw English into `Translated`; the `as Translated` selector missed `<Translated>x`, `as i18n.Translated`, aliases and `as never`.
Decision: `src/web/placeholder-kinds.ts` classifies all 426 placeholders of lang.json's 321 keys, 84 `copy` (catalogue text: takes `Translated`) and 342 `data` (names, counts, dates, money, machine words, browser-filled values: any string or number), with no default; `i18n.spec.ts` fails on a placeholder without a kind or an entry the catalogue lacks. A key type wider than one literal must pass `Translated` for every placeholder that is copy in any key it may be. A table, not a `{name:copy}` marker in lang.json: TypeScript widens a JSON import's values to `string`, so no type can read a marker.
`closet/no-forged-copy` (`scripts/lint/forged-copy.mjs`, on the existing projectService) refuses any `as`, `<T>x` or type predicate whose type is any, never, or carries the brand anywhere; `as const` passes. Specs stay exempt: they forge messages to test the handler, and nothing ships or imports one. Lint time is unchanged.
Consequence: a placeholder that may be either catalogue text or user data (a name or a category label) is data. Known limits: overloads, `declare` and `any`-typed values passed in (`no-unsafe-argument` warns) are outside the rule; `tHtml`/`tAround` mint no `Translated`, so they keep plain params.

## 2026-11-16 — SnapStrip desktop modes: a choice keeps its strip, browsing strips become rows or grids (#1065)

Why: from lg Today's and Ideas' cards were a phone carousel (the first centred beside a 500 px spacer, the second cut off), and the `options` size had solved the same for one page with its own classes.
Decision: `SnapStrip` takes `desktop: 'strip' | 'row' | 'grid'`, typed by `StripDesktop` so a `listbox` strip (Styling, Recreate: the centred item is the value) allows only `strip` and `listbox={false}` must name one. `grid` lays the items on `IDEA_GRID` (now `lg:`-only) and scrolls nothing; `row` drops the spacers and snaps to the start. Sizes split their phone classes from their `lg` step so a mode drops the step rather than overriding it; `options` became `peek` + `grid`. snap-strip.js reads `data-snap-desktop` and, while `(min-width: 64rem)` matches (decided at a strip's first watch and again on the query's `change`), gives it no observer and no centring; a row's steps page by `scrollBy`, its arrows move focus.
Consequence: the design listed Recreate as a `row`, but its strips are choices, so they stay strips. A window resized across lg switches each watched strip's mode live (the observer and tap-to-centre attach or detach). Today renders "Plan my week" twice (beside the weather from lg, the foot below it) rather than reordering the DOM.

## 2026-11-16 — A key made only of data placeholders returns string, not Translated (#1109)

Why: `gallery.PAIR` "{a} + {b}" and `sizes.BRAND_NOTE` hold no catalogue copy, yet `t()` returned `Translated` for them, so any string could be laundered into a copy sink; #1100 only justified each one in a `FORMAT_ONLY_DATA` table.
Decision: `t()` returns `TextFor<K>`: `string` for a key in `DATA_ONLY_KEYS` (`placeholder-kinds.ts`; text only placeholders and punctuation, every placeholder data), else `Translated`. The list is written (TypeScript cannot read a template) and `i18n.spec.ts` derives it from lang.json and PLACEHOLDER_KINDS. `FORMAT_ONLY_DATA` is gone. A table of copy keys is typed `CopyKey`, not `StringKey`.
Consequence: a new all-data format key fails the spec until listed. `gallery.FEELS`, `FEELS_TYPICAL` and `trips.TYPICAL_DAY` `range` became data (they took `weather.RANGE`, a laundering site); `trips/weather.tsx` `rangeLabel` returns `string`.

## 2026-11-16 — ActionBar: the shell places a page's bar; a row's height is one token (#1063, #1030)

Why: Laundry's Mark washed and select mode's bar were `fixed bottom-dock left-rail right-0`, so at 1440 the button sat 400 px from the rows it acts on; the scroll padding keyed off `.fixed.bottom-dock` and reserved a hand-copied 3.5rem, short of the bar on a coarse pointer and once its text wrapped at 200%.
Decision: `PageShell actionBar` renders `ActionBar` (`src/web/layout/action-bar.tsx`) as `#<name>-actions`. Every bar follows the body in the DOM (the phone's visual order). A `row` is fixed above the dock below lg and from lg sticks under the app bar at the column's head, lifted there by `order` in a flex `<main>`, not by the markup. A `stack` (Styling's, height varies) follows the body, sticky in its flow below lg, the 20rem column beside it from lg (`COMPOSER_COLUMNS` and `endsOnBar` are gone). Box, places, scroll padding and the shell's reservation live in main.css's action bar block. A row is `--action-bar-h` tall by construction (padding, border, `--size-field * 8`, in rem) and never wraps, scrolling sideways at large text, so CSS alone keeps the reservation equal to its real height; measuring it in script was the alternative.
Consequence: the phone's first screens are pixel-identical; a page ending on a row is 1 CSS px taller (57 px reserved, the bar's real height, not 56). Controls outside their form use `form=`, and script reads a form's controls through `form.elements` (outbox.ts's full-queue guard did not). On a phone Tab reaches the rows before the bar. Every page renders `#<name>-actions` (empty and `hidden` without a bar), and a body swap answers through `PageFragment`, which sends it out of band: a filter in select mode once left no bar, or a stale one whose Save named a missing `#pick-form`. The share page's "Shared by" line stays fixed: it holds no control, so it is no action bar. Styling's column now starts beside its header; D15 moves it onto `panel`, whose aside top is the bar's place there.

## 2026-11-16 — `split` keeps the phone's order: the outfit page's garments stay last, as thumbs (#1068)

Why: §4 of the desktop plan has the outfit page's right column as actions, the garments as `GALLERY_GRID` tiles, then its wears; the phone shows actions, planned, worn, then 80 px thumbs, and its proposal, agent badge and notes before the collage. One DOM order cannot give both, and the plan's first rule is that the phone stays as it is.
Decision: the phone order wins (coordinator, 2026-11-16). The subject region holds what a phone reads before the picture (Muse's proposal, the badge, the notes) above the collage; the body keeps the phone's order and thumbs. The body's `gap` moved to `data-gap` (`--page-gap`, main.css) so a split page leaves the same gap between subject and body on a phone.
Consequence: phone pixel-identical (exact diff at 390); at a desktop the outfit's garments are last and small. Tiles there would need a phone change, decided on its own.

## 2026-11-16 — lg-check asks Tailwind, not a regex (#1126-#1129)

Why: three review rounds each found a class spelling (`not-max-lg:`, `*:`, `[@media(min-width:64rem)]:`, `word:word` strings) the guard's own regex and allowlist got wrong; Tailwind's grammar is not regular.
Decision: `scripts/lg-check.ts` takes candidates from `@tailwindcss/oxide`'s scanner, compiles each against `views/assets/main.css` and counts it when the CSS it adds has a width `@media` that holds at 64rem+ but not just below it (`sm:`/`md:`/`max-lg:`/container queries do not). `build()` is cumulative, so a candidate is judged by the media preludes it adds. Counts are occurrences.
Consequence: needs node_modules (runs in ci-quick after ci-deps and in pre-commit, ~1 s); `@tailwindcss/node` is a transitive dependency of `@tailwindcss/cli` (typed by `scripts/tailwind-node.d.ts`). Re-seeded: calendar-page 44 to 43 and styling-page 28 to 26 (prose mentions of `lg:`); total 112 to 109.

## 2026-11-16 — A lost pairing race's marker heals by a claim record, not by "unknown id" (#1049)

Why: a crash between losing `pairInstallOnce` and `withdrawMarker` left this claim's marker beside a database paired elsewhere, refused forever as another install's. The `install` table holds one id, so "an id the database does not know" is every foreign marker too (#833's case): it cannot tell the two apart.
Decision: `storage_claim` (migration 0070) records each fresh id before `markThenPair` writes its marker; pairing (`pairInstallOnce`, `repairInstallId`) forgets the paired id in the same transaction. At boot a marker whose id is still recorded, beside a database paired with another id, is moved aside and the directory claimed as unmarked (`healOrphan`). Withdrawing is one rename straight to an orphan name of its own (`.closet-storage.orphan-<id>-<random>`) before reading it, so two healers never remove each other's and no crash strands a marker under a name nothing reads; never deleted: the loser may be the real share, which `--repair-storage-identity --orphan <id>` puts back. Withdraw failures are `StorageIdentityError` (`unreadable`, code only).
Consequence: an unrecorded id, or one once paired then re-paired away, stays the `unpaired` refusal; so does an orphan from before 0070 (recovery: docs/operations.md, Orphaned markers). The table holds only first boots' losing claims, never pruned.

## 2026-11-16 — `closeSwitchedContext` is only `close()`: no CDP fan-out at teardown (#1104; replaces #886's unroute)

Why: trips' warm step timed out with `unrouteAll` pending after `setOffline(true)` had answered (a hang earlier in the step reports `setOffline` instead, tried). Both are calls Playwright sends to every page and service worker of the context and awaits without a deadline; a worker stopped through CDP hangs either one every run, while `close()` (the browser's own call) still answers. The natural stop was not caught in about 100 local runs.
Decision: the switch's route stays until the close and fails every request once closing, its handler dropping target-closed errors only then (#867); `closeSwitchedContext` marks the switch offline and closing, then `close()`. `test/support/service-worker.spec.ts` stops the worker and bounds the close (the helper's contract, no app server; not a scenario).
Consequence: #886's "a handler must not catch its own abort()" no longer applies: nothing awaits the handlers' invocations now. Never add `setOffline` or `unrouteAll` back to the teardown.

## 2026-11-16 — A session or account drop leaves Discard's tombstone, label emptied (#1042)

Why: since #1037 tabs read how a write ended from the store alone, and a record gone means saved. A sign-out's discard and another account's claim (page and worker) deleted records, so a second tab still open on the old account showed the dropped tick as saved until it reloaded.
Decision: every drop runs `dropQueuedWrites` (`outbox-store.ts`) in one readwrite transaction: `atDrop` turns each unsent record it names into `droppedRecord` (a `discarded` tombstone, its label emptied: the garment's name does not outlive the account here) and prunes expired tombstones of any account. No new state: every reader already treats `discarded` as ended, unsent and uncounted.
Consequence: another account's tombstones now stay up to `DISCARD_TOMBSTONE_MS` instead of going at the claim; they carry key, path and fields, never a label. Only the drain's deletion of a non-queueable path still deletes.
Review round: they share keys with the next account's records (`packed:<trip>:<item>` on a shared trip), so the page reads only its account's (`recordsOfAccount`, the `account` index) and `regionEnd` judges by account and key. Not a store re-keyed by account: `keyPath` is the record `id`, never the key, and a version bump would stay blocked behind older tabs (#871). A drop looks readonly first and writes nothing when nothing changes: the page claims on every load.

## 2026-11-16 — A drop gives every entry stored meanwhile its expiration row (#1025)

Why: rows, cache, rows (#1019) left one window: a store between `caches.delete` and the second sweep kept its entry and lost its row, so maxEntries never evicted it until the next drop. A gate was tried in #1023 and reverted; a store lands whenever it lands.
Decision: `dropCacheAndRows` (`src/web/shell/cache-drop.ts`, unit-tested on a fake cache) ends by giving each entry of a recreated cache its row (`CacheExpiration.updateTimestamp`), skipping the worker's records, the offline page (`outsideExpiration`) and an image an ended generation's store is still writing (`createStoreFlights`: its cacheDidUpdate deletes it). Restamping, not deleting: a store whose put has landed and whose row has not yet would otherwise lose its entry, and a seconds-old entry's restamp moves nothing.
Consequence: after a drop every governed entry has a row; any store after the last step writes both itself. The step runs only if something recreated the cache (`caches.has`), so a drop never creates an empty one.

## 2026-11-16 — Calendar density: the room beside the collage, and the Calendar's `lg:` as roles (#1070)

Why: D12 asked for a month of about 760 px and a three-occasion week of about 900 at 1440, but D6 (#1096) ruled that no desktop step draws a garment smaller than the phone; `OUTFIT_GRID` for the plan page would have turned the phone's rows into two columns.
Decision: a month cell from lg puts its date column beside the phone-sized `month` collage (`MONTH_CELL`, `MONTH_DAY`): 1042 to about 830 px. The week keeps D6's `cell` step: a five-occasion week stays 1793 px, since only smaller pieces would shorten it. The plan page is `wide`, its head a `PageBand`, its outfits `PICK_GRID` (rows on a phone, `--tile-pick` 18rem from lg: 3172 to 1074 px). Every Calendar `lg:` became a role in `layout/calendar-grid.ts`, still counted: `layout/` is no longer exempt wholesale, only its shared primitives by name (lg-check 109 to 112: the Calendar's 72 are 67 there, plus `page-band.tsx`'s 8).
Consequence: a Calendar page adds desktop behaviour as a role there, never a page class; the phone stays pixel-identical (390 px diff against main: only the weather line's clock differs). A trip's add page shares `PICK_GRID` through `SavedOutfitPicker`.

## 2026-11-16 — Wardrobe facets: one docked filter sheet, re-rendered by every answer (#1067)

Why: at 1440 the filters were a modal over the grid. Docking must not render the form twice. A first cut kept the docked form across its own Apply, for focus and scroll, but htmx's history snapshot serialises attributes, not a radio's `checked` property, so Back showed a filtered grid beside facets with nothing checked.
Decision: the Closet tab is `layout="facets"`, its aside one `Sheet kind="filters"` that main.css shows closed in place from lg (`expectDockedFilters`); its opener is `dockedFiltersOpener`, hidden there by CSS (no page `lg:`). Every fragment answers the aside out of band as `innerHTML` (`PageFragment`), so its markup is always the URL's state. The aside, not the box, scrolls, so the region element and its scroll survive. Apply and Clear keep ids, so htmx refocuses them.
The page has one keyword field, the scope row's `#search-form` at every width, which Apply and Clear `hx-include`. A field of the filter form (`form=`) cannot submit on the phone: WebKit and Blink skip implicit submission when the default button (Apply, in the closed sheet) is not rendered. Search at the facets' head (§4's picture) would have drawn the body's field into the aside, which comes earlier in the DOM, so Tab would reach it after every facet.
Consequence: from lg search stays in the scope row, not at the facets' head. `/` focuses it (`public/js/search-shortcut.js`). The `@hidden-control` grep became `closet/no-hidden-control` (scripts/lint/hidden-control.mjs), which reads computed classes. Select mode stays `single`.

## 2026-11-17 — Dock labels key on the widest label's need; the week's scroll was never the app's (#1027, #1087)

Why: the dock's `width < 22rem` query hid labels on 320-350 px phones where they fit. A CSS-only overflow test that hides all five together does not exist (a flex-wrap clip hides each label alone, so 200% at 390 would show "Today" and drop "Wardrobe"; scroll-state queries are Chromium-only).
Decision: the query stays a container width, in rem so it follows the text size, set from the labels' measured need: Wardrobe, the widest, is 3.2rem at the label's size, and the query reads the content box (five links), so 5 x 3.2 = 16rem, 17rem with a margin (a 288 px dock). `test/trips.spec.ts` measures every label fitting at 290 and 340 px and hiding at 340 px / 200%. 390 px is byte-identical (100% and 200%).
Consequence: a longer label (a rename, a sixth tab) fails that measurement until the 17rem is raised. Separately, the calendar week was not "opening a day higher": 36 throttled captures with the weather delayed up to 1.2 s were byte-identical at scrollY 760. Only the spec's click scrolled. The shot now settles and scrolls itself, and is taken twice.

## 2026-11-17 — The garment form's photo is a subject from lg only; its actions stick in the form (#1069)

Why: §3.7 makes FormPage `aside` the shell's `split`, whose phone stacks the subject first, but the issue holds the phone at 390 unchanged (a 4:5 photo would push every field a screen down on a form reached from that photo's page). ActionBar was checked for Cancel and Save and does not fit: it is the page's region outside the form, fixed above a phone's dock.
Decision: `split` takes `subjectBelowLg: 'hidden'` (`data-subject="lg"`: below lg no subject and the narrow single column), used only by FormPage's `aside`. The subject is `GarmentPhotoView place="form"` (moved to `garment-photo.tsx`): the page's photo and cutout state without its tools, its image lazy so a phone never fetches it, its poll carrying `place`. Cancel and submit are `.form-actions`, sticky at the window's foot inside the PostForm from lg (`--form-actions-h` in the scroll padding). `FieldRow` (`FIELD_ROW`) pairs brand and size from lg; the repair's day and cost already pair at every size (`FIELD_GRID`), so it stays.
Consequence: a hidden subject still polls a pending cutout on a phone (htmx trigger conditions need eval, refused by the CSP); rare and capped. A new subject for a form goes through FormPage `aside`, never a page `lg:`.

## 2026-11-17 — `panel`'s aside continues the body's flow on a phone; `CARD_GRID` has no gap (#1071)

Why: a trip's phone order is days, packing, extras, notes; `panel` stacks body then aside with the region's own 1rem, not the body's 1.5rem gap, and `CARD_GRID`'s `gap-4` matched neither the trips list's `gap-2` nor Capsules' `gap-6`.
Decision: the aside that follows the body takes its `gap` (`PageAside`'s `data-gap`; above it on a phone, 1rem from lg), so packing, extras and the notes move into it unchanged; it is sticky and capped like `split`'s subject. `CARD_GRID` carries only columns; each list keeps its own gap at both sizes. `PICK_GRID` is `OUTFIT_ROW_GRID` (`--tile-outfit-row`), as a trip day's outfits use it too.
Consequence: phone pixel-identical (exact 390 px diff against main). The notes are in the packing aside at a desktop: only what the phone shows last can move to `panel`'s aside.

## 2026-11-17 — Profile's rows are one list behind the index and the settings nav (#1072)

Why: the nav beside a setting's page and Profile's index list the same settings; two lists would drift (a new setting on one only), and the nav may read nothing (the statement budget).
Decision: `SETTINGS_ROWS` (`src/web/auth/settings-rows.tsx`) is the one list (id, href, label, optional `when`); `ProfilePage` renders it with `SETTING_SUMMARIES` (`pages.tsx`), `SettingsPage` (`index` layout; style, sizes and tokens moved onto it) renders `SettingsNav`, labels only. A page names its row (`section`), which gives its back arrow and its `aria-current`. Below lg the aside is hidden and the shell is as narrow as `single`, so the phone is unchanged.
Consequence: a row's `when` reads config only (Notifications: PWA*ENABLED, Weather: WEATHER_ENABLED); Devices was shown only while a device token existed, which the nav cannot know without a query on every settings page, so it is always a row and its page has the empty state (`devices.NONE`). `PUSH_SETTINGS*\*`moved to`push/urls.ts` so the list imports no view.

## 2026-11-18 — Styling is a `panel` whose aside is the phone's bar; the `stack` action bar is gone (#1073)

Why: D5 left Styling on a `stack` action bar whose desktop grid (`body bar`, 1fr 20rem) was a second `panel` written in the action bar's CSS, and its preview's whole shape spelled every class twice (`group-open:` and `lg:`, which had to agree). Rows at w-40 made seven rows 1768 px at 1440.
Decision: Styling is `PageShell layout="panel"` with `StylingAside` (preview, fit line, Shuffle and Save) as its aside and `asideBelowLg: 'bar'` (`data-aside="bar"`): the phone keeps #664's sticky bar from the same markup. `ActionBar` is one `row` again (no `kind`). The preview's whole shape is main.css's `preview-whole:` variant (details open, or from lg). Snap strip's `roomy` size is gone: garment rows are `regular`, `small` steps to it from lg.
Consequence: phone pixel-identical (exact 390 px diff against main: new, an outfit, a locked row, the preview opened). Seven rows 1768 to 1432 px at 1440 and 1280 (the design's 1150 assumed smaller row chrome; a desktop tile never draws a garment smaller than the phone's w-28). lg-check 112 to 103 (styling-page 26 to 17, 16 of them `preview-whole:`).

## 2026-11-18 — A page left out of the first worker's claim asks for one (CLAIM_CLIENTS, #1140)

Why: `clientsClaim()` claims at `activate`, and a claim skips reserved clients (a navigation not yet committed). A page whose navigation began while the first worker installed (a quick sign-in on a slow device) commits after the claim, uncontrolled for good: no `controllerchange`, no warm, every boosted tap past the worker. Under load it hung the trips scenario's second device in `waitForServiceWorker` (trace: worker active at 70184, `/wardrobe` loaded at 70231, never controlled); `close()` was only where the timeout reported.
Decision: `pwa.js` (`claimIfUncontrolled`), once `ready`, posts `CLAIM_CLIENTS`; the worker asks every uncontrolled window for its build then (`BUILD_QUERY`, 3 s deadline, answered from `<html data-asset-version>`) and claims only when all say its `STATIC_BUILD` (`claimOwnBuildPages`): `clients.claim()` takes them all, and a hard reload after a deploy holds the next build's assets. Stateless: builds remembered per request were lost when the worker stopped, stranding pages. A one-shot "no update pending" check raced register()'s update check. `pwa.js` reads `controlling` as the update only when the controller is the worker it saw waiting (Workbox fires it on every controllerchange).
Consequence: a step of the pwa scenario constructs the race, an other-build page left unclaimed, and a worker stopped between two requests; no scenario added. Outside production the page's asset version is not the worker's build, so nothing is claimed there. The warm's fetches were not the stall.

## 2026-11-18 — Sign-out's discard stops the drain; expiration rows without an entry are swept on activate (#1157, #1155)

Why: sign-out's discard waited for the drain's whole turn, one REPLAY_TIMEOUT_MS per leftover, while still sending records the user chose to discard. Separately, imageStore deletes a stale image in its `cacheDidUpdate`, then the ExpirationPlugin after it writes the URL's row, which outlived its entry and counted toward maxEntries; workbox-expiration 7.4 exposes no per-URL row delete (`CacheExpiration` has only `expireEntries`, `updateTimestamp`, `isURLExpired`, whole-cache `delete`).
Decision: `discardAtSignOut` first stamps the leftovers `heldForDiscardAt` in the store, which every tab's drain reads before each send (`sendable`): a per-tab signal missed the tab holding the lock, a channel message a tab that missed it. Released in a finally; an unreleased hold lapses after `DISCARD_HOLD_MS`. The worker sweeps after each activate, outside `waitUntil` and under `SWEEP_DEADLINE_MS` (a hung IndexedDB open must not strand clients) (`pruneOrphanRows`, `views/assets/expiration-rows.ts`) through Workbox's own database (`workbox-expiration` v1, `cache-entries`, opened with Workbox's schema), deleting a row only if its URL was missing from the keys read after the rows and it is still stamped before the sweep began.
Consequence: an orphan row lives until the next deploy's activate, not forever. A Workbox major that bumps that database's version makes the sweep fail its open: logged, nothing deleted; recheck `CacheTimestampsModel` on any workbox-expiration upgrade.

## 2026-11-18 — An outbox settle writes only the fields it owns, onto the copy its transaction read (#1161)

Why: settle put back a whole record built from the drain's copy, read before the send; a sign-out hold stored meanwhile (`heldForDiscardAt`) was erased by a 5xx's write-back, and the next drain sent the write the user chose to discard. Try again had the same gap between its read and its write.
Decision: a settle carries a `ReplayChange` (state, reason, attempts, serverErrors, stuckAt, discardedAt) applied by `settledRecord` to the record read inside the readwrite transaction; `replayQueue`'s steps, Try again (`UNSTUCK`) and Discard (`discarding`) build only changes. Rejected: the hold in its own object store, which needs a database version bump that tabs of older builds block (#871).
Consequence: a new record field survives every settle unless it is added to `ReplayChange`. The other writes already read in their transaction (`rewrite`, `dropQueuedWrites`) or put a new record (`putCollapsed`).

## 2026-11-18 — Styling's Save is an action answering the path it lands on (#719)

Why: Styling was the one feature whose model and Save lived in its routes file (1185 lines); Save ended in `pickTo`, which takes the reply, so its rules could not be called without Fastify.
Decision: `styling/styling-actions.ts` holds every read and Save, each taking the Actor and throwing its refusals; `saveStyled` answers the landing path, and the route redirects (303). The gallery's `pickTo` became `pickToPath` plus the redirect, with `savedOutfitPath` the one spelling of "the week, else the outfit, flagged when already saved". `model.ts` holds the pure builders. No Styling API route: Save's twins already call the actions Save ends in.
Consequence: a new Save branch goes in `saveStyled`, and its op line in the action it ends in; `routes.tsx` stays parse, call, render.

## 2026-11-18 — The scope row asks from the facets, so an unapplied tick survives (#1144)

Why: from lg the facets are always on screen, and search Enter, a chip's × and the capsule menu answered facets rendered from their URL, which lacked a tick not yet applied: the tick vanished.
Decision: a chip's × and the capsule menu send the filter form's fields (`fromFilters` in `wardrobe-page.tsx`: bare `hx-get="/wardrobe"`, `hx-include="#filter-form"` plus the keyword, `hx-params="not <name>"` for a chip and for All garments, `hx-vals` for a capsule, never an empty value: it would push `capsule=`); search's Enter submits the filter form (`SEARCH_THROUGH_FILTERS`, inline `onsubmit`, `hx-boost="false"`). The tick is in the pushed URL and comes back checked: the facets still mirror the URL after every navigation (#1067's rule); answers that skip the facets would break it for a chip or a capsule.
Consequence: the search form's hidden filters stay for the no-script GET; including the filter form into it sent each filter twice (a 400), and `<noscript>` around them fails because htmx parses swaps with scripting off. Closing the phone's `filters` sheet without Apply resets its form (`DISCARD_UNAPPLIED`, `sheet.tsx`), so a tick left there is never applied by a later request; the docked facets never close and send their live ticks.

## 2026-11-18 — From lg the bar's title shrinks before its tabs, by shrink weight (#1110)

Why: tabs at `flex: 1 0 auto` never shrank, so at 200% text at 1024 px the title's floor, the tabs and the actions overflowed the header and pushed the actions off screen; at `1 1 0%` a long title squeezed the tabs to nothing.
Decision: the title is `flex: 0 100000 auto` with a 5rem floor and the tabs `1 1 auto` (main.css). Flex has no shrink priority; a weight that large gives the title the whole shortfall (the tabs' share is under a layout unit) until its floor, then the tab row shrinks and scrolls inside the bar.
Consequence: `test/trips.spec.ts` at 1024 holds both: a 60-character title cut, tabs unscrolled at 100%; the row scrolling and the Wardrobe's actions on screen at 200%.

## 2026-11-18 — The refresh's backoff bookkeeping is pure; a tombstone is a record, not "gone" (#905, #1164)

Why: `refreshOlderBuildPages` kept its per-key backoff decisions (who is asked, what a failure or any other answer does to a record, whether the walk is recorded) inline in the worker, where no spec could reach them; and `queuedIn` was a predicate `stored is OutboxRecord` that is false for a real `discarded` record, so TypeScript narrowed a tombstone to `undefined` in the false branch.
Decision: `planRefresh`, `backoffAfter` and `walkRecord` (`src/web/page-cache.ts`) own those decisions, unit-tested in `page-cache.spec.ts`; the worker only reads and writes the cache around them. `isQueued(stored): stored is QueuedRecord` (`outbox.ts`) names what it checks, so its false branch keeps the tombstone's type.
Consequence: a new backoff rule goes in those functions with a case, not in the worker. `service-worker.spec.ts` skips on `browserName !== 'chromium'` (`CDP_IS_CHROMIUM_ONLY`): no other browser has a CDP session, which `test/AGENTS.md`'s "never on `!== 'chromium'`" is for Safari-only limits.

## 2026-11-18 — The spec names its schemas after the emit, not in the routes (#714)

Why: TypeBox inlines every titled schema at each use and writes anyOf-of-literal enums, so a generated client got one nested type per copy and a try-each-branch feed decoder.
Decision: `nameSchemas` (`scripts/api-spec.ts`) hoists each title into `components.schemas`, collapses single-value string enums, and discriminates the feed's item on `resource`; Fastify still serializes through the inline schemas, so no response changes. Copies compare by sorted-key shape; two shapes under one title fail the emit.
Consequence: a new resource schema needs a unique `title`; a feed branch is titled `<Resource>Change` so the discriminator can map to it.

## 2026-11-18 — Client modules are TypeScript sharing the views' names; plain JS only shrinks (#713)

Why: the installed app's offline state, freshness, back and push ran as unchecked JS: a renamed `data-*` attribute or dataset key shipped with every check green, and freshness.js duplicated four server constants because it could not import TS.
Decision: connectivity, freshness, back, pwa, push and six small modules moved to `views/assets/page/*.ts` (strict `tsconfig.page.json`, in `npm run typecheck`), bundled by `buildPageModules` (`npm run generate:pages`, which replaced `generate:outbox`) to their old `public/js/` URLs with every importmap name kept external. The names they read are `src/web/page-contract.ts`'s constants, spread by the writing view; the heartbeat's header became `src/live-answer.ts` (one spelling, bundled into connectivity: the `live-answer` importmap entry is gone) and the page tag `src/page-tag.ts`.
Consequence: no new plain-JS module: `scripts/ci/plain_js.conf` is the 17 left, shrink-only (`make plain-js-check`), and replaces follow-up issues. main.css still spells data-needs-network and data-connectivity by hand; Tailwind scans `views/assets/page` and `outbox.ts`.

## 2026-11-18 — The server compiles under `strict: true` (#710)

Why: `noImplicitAny` and `strictBindCallApply` were off (upstream's NestJS-era flags), so an untyped parameter or an imported JS module flowed as `any` with the type-check green. Turning them on found 10 errors, none in raw-SQL rows.
Decision: `tsconfig.json` is `strict`. It sets `allowJs` with a TS-only `include`, so a spec importing `public/js/*.js` or `scripts/lint/*.mjs` gets the module's JSDoc types; JS is reached only through an import, never checked (`checkJs` off). Fastify's logger is typed `FastifyBaseLogger` in `createApp`, so the app is the plain `FastifyInstance` every `register*` takes (`strictFunctionTypes` refuses a pino-typed one).
Consequence: `no-unsafe-*` is `error` everywhere but `test/integration`, where 93 of the 109 violations strict surfaced are parsed JSON bodies asserted by value (four rules off there; a typed JSON helper would turn them on). Vitest's asymmetric matchers return `any`: in a typed literal one is cast to what it stands for (`expect.stringMatching(...) as string`), an object matcher `as unknown`.

## 2026-11-18 — Page modules build into their own directory, public/js/gen/ (#1177, #1178)

Why: building the TS page modules into public/js/ beside the tracked plain JS meant the build could not tell its stale outputs from source files; the manifest-and-hash cleanup it needed took four review rounds of edge cases (tracked files, no git, the legacy list, watcher races).
Decision: `buildPageModules` writes only `public/js/gen/` (gitignored whole) and leaves it holding exactly its outputs, unchanged bytes kept for precompress; served as `/js/gen/<name>.js` through `pageModuleUrl` (`src/web/layout/import-map.ts`), under the existing `/js/` static prefix, precache glob and versioned root. The manifest, hashes, `trackedNames` and the legacy handling are gone.
Consequence: converting a plain module moves its URL to `pageModuleUrl`. A checkout built before this has untracked `public/js/<name>.js` copies, which the Dockerfile's `COPY public` would ship: each build deletes a page module's name there when git says it is untracked (one `ls-files`; skipped without git, as in the image), never a tracked plain module. No .dockerignore: it cannot say "untracked", and every other leftover in public/ the build reconciles itself.

## 2026-11-18 — The statements file holds routes only, so ci-metrics ignores tier order

**Why:** `make ci-db` itself wrote `GET:unmatched` and `POST:unmatched` (a spec's 404 no route matched) into `build/statements.json`; the collector refuses a key without a `/route`, so `make ci-metrics` exited 2 on a clean tree (#720). The e2e tier never wrote the file.
**Decision:** `noteStatements` (`test/support/statement-budgets.ts`) drops a request with no route template; only `recordQueries` blocks, only for real routes, feed the file.
**Consequence:** `ci-db ci-e2e` and `ci-e2e ci-db` give the same 88 statements keys. `ci-metrics` also needs `ci-unit`'s `tier-unit.json`.

## 2026-11-18 — The dup collector skips the generated OpenAPI spec; the ratchet was stale, not doubled

**Why:** jscpd read `src/web/api/openapi.json` (generated, committed): 5.47 % duplication and 307 clones, all inside that file. Real code is 0.12 % and 18 clones. The test counts (unit 2824 in 172 unique files, none under dist/ or a worktree) and the size/fan figures are real growth since the 2026-11-13 baseline (src 580 to 821 files, `schema.ts` 2427 to 2923 lines).
**Decision:** `.jscpd.json` (merged over devkit's base by `--base`) ignores `**/openapi.json`.
**Consequence:** a new generated file under `src/` that is not TS gets an ignore there.

## 2026-11-18 — htmx settles no attributes

Why: htmx inserts an element that replaces one of the same id wearing the old element's `class` and `style`, applying its own only after the 20 ms settle delay, for CSS transitions. A month cell's weather chip arrived in its empty slot's classes (base size, not `text-xs`), widening the lg date column, then shrank; `calendar.spec.ts` measured the date and the chip on either side of the settle and failed once.
Decision: `HTMX_CONFIG.attributesToSettle` is `[]` (`src/web/layout/layout.tsx`): every swapped element is drawn as the server sent it from its first frame. Nothing used the settle for a transition.
Consequence: a CSS transition between an old and a new class on swap is unavailable; one that needs it animates on its own (`@starting-style`, a keyframe). The calendar scenario records the chip at insertion (a MutationObserver, ahead of the settle timer) and requires the settle to move nothing.

## 2026-11-18 — Area docs hold invariants and gotchas; reference moves beside them (#723)

Why: the auto-loaded set was 617 KB across 41 files (root 33 KB, nine area docs over 20 KB): every turn in an area paid 10 to 37 KB of prose that copied route lists, statement counts and log sentences the specs already pin, and every feature PR appended its story. The audit counted 7 stale names in it.
Decision: an area doc holds invariants, gotchas, who-owns-what and pointers, under 8 KB (root under 20 KB), defined in `docs/conventions.md#what-an-area-doc-holds`. Route tables, statement counts and log sentences are deleted (a `scripts/ci/docs_rules.sh` grep rule refuses their return). Everything else that was cut moved unchanged to a `reference.md` beside the doc (nothing loads it unprompted; the doc's first lines link it and list its topics); the root's cut sections moved to `docs/web-layer.md`, `docs/workflow.md`, `docs/conventions.md`, `docs/architecture.md`, `docs/operations.md`, `src/web/security/reference.md` and `src/db/reference.md`. Decisions already dated inside those bullets stay in decisions.md; no decision was deleted.
Consequence: a PR that changes an area's behavior edits its doc only for a changed invariant or gotcha, and a story goes in decisions.md, not the doc. The cap is devkit's: request the 8 KB / 20 KB caps there now the cut has landed.

## 2026-11-19 — Statement counts have one owner: the specs; API twins come from the parity manifest (#721)

Why: the counts were hand-pinned in the `*-statements` specs and also described as held by the metrics ratchet, which since 2026-11-13 only reports; `api-statements.spec.ts` (2,600 lines) spelled every API twin's method, URL and status by hand although `PAGE_WRITES` already names each twin.
Decision: an API twin is a `TwinCase` (`test/integration/twin-statements.ts`): `PAGE_WRITES` gives its operation (a read, or a write of several twins, names it), the app's registered route its URL and success status (the highest 2xx it declares), and the case only what each side sends and its `extra`. Rows come from `statement-rows.ts`. `POST /wardrobe/:id/wear` now lists `unwearGarment` too (`worn=0`). `build/statements.json` is a report.
Consequence: a new twin's count is one line in the table; a case naming a page route the manifest does not twin fails at collection. The before and after `statements.json` of the spec matched key for key.

## 2026-11-19 — The spec emitter walks schemas by structure (#1197)

Why: `nameSchemas` walked every object in the OpenAPI document as a schema and skipped keyword lists (`DATA_KEYWORDS`, `NAME_MAP_KEYWORDS`); three review rounds (#1167, #1196, #1197) each found a name that was also a keyword (a `default` response, a component called `example`).
Decision: it visits only the document's schema positions (parameters, media types, headers, `components.schemas`) and, inside a schema, only JSON Schema's applicator keywords (with draft-07's tuple `items: [...]` and `additionalItems`, which `Type.Tuple` emits); every other value is data by construction. A position it does not walk (another component kind, `webhooks`, `callbacks`, encoding headers) fails the emit.
Consequence: a new applicator keyword or schema position is added to its list in `scripts/api-spec.ts`; there is no list of data keywords to keep.

## 2026-11-19 — The page audit's accessibility counts are a ratchet (#722)

Why: nothing checked accessibility past the signed-out login page (Lighthouse), and the audit already visits every page as the demo persona, but through `inject`, with no browser.
Decision: `audit:pages` first opens each plain-GET page step in Chromium at 390 px on a loopback port (`scripts/audit/a11y.ts`), the browser's writes answered 204 in the browser so the walk's seed and rate-limit budgets are untouched, and records per page the nodes of each axe rule, text fields under 16 px and tap targets under 44 px (`a11y` in the report, still version 2: a report without it compares as before). `--compare` fails on any increase; times and counts still only print. Lighthouse's `color-contrast` is an error.
Consequence: a PR that adds a violation fails the nightly; one that fixes some refreshes the baseline. The counts are a baseline of what exists (serious `label-content-name-mismatch`, `nested-interactive`, hundreds of small targets), not a pass.

## 2026-11-19 — Accessibility kinds come from the element, not axe's selector (#1207)

Why: `--compare` fails the nightly on a new kind, so a kind must not follow the seed or the clock; three review rounds each found another hole in deriving it from axe's selector strings by regex (escapes, data values, coarseness).
Decision: axe-core runs in the page with `elementRef` (injected from `axe-core`, no `@axe-core/playwright`), and the same `page.evaluate` describes each violating element axe returns, after htmx is idle, so no target is looked up again; a run the page changed during (a MutationObserver around it) is rerun, twice at most, then the page fails (`runWhileStill`, injected by its source). A kind is the tag, explicit role, an input's or button's type, its classes, a link's route shape (like a form action's) and its nearest region (a form's action, a section's id or `aria-labelledby`, a landmark). `kindOf` keeps only design-system classes (main.css's and daisyUI's components', no BEM modifier) and, of any value, only a code word (lower-case letters and hyphens), else `*`.
Consequence: no selector is parsed anywhere; a new region worth telling apart is a section with an id. The unit spec fails on a digit in any baseline kind.

## 2026-11-20 — A tap target is what a fingertip's hit test reaches (#1210)

Why: the audit's `target < 44 px` read each control's own box, so the 44 px hit areas `main.css` has drawn on a coarse pointer since #636 never counted (125 kinds, most of them already reachable), and an overlap between two areas never counted against either. The 44 px is our rule (WCAG 2.5.5, Apple's minimum); axe's `target-size` is 2.5.8's 24 px and never fired.
Decision: one definition, `tapMisses` (`test/support/tap-area.ts`), serves the audit and `expectTouchTargets`: a 44 px disc centred on the control's tap box (it, its labels, its positioned pseudo-elements), each control scrolled into view, its centre and eight rim points hit tested with `elementFromPoint`, each probe's pixel square inside the disc (Chromium tests the square from the point, and the later of two meeting boxes wins it), the rim half a pixel in, so a disc within a pixel of 44 passes. Scrolling and its restore run in one synchronous pass, so no paging sentinel fires.
Consequence: a hit area counts and a neighbour's over it counts against; the fix for an overlap is spacing, never loosening the measure. A calendar day cell links only its date, stretched over the cell (`cell-link.ts`), so its label starts with its visible text.

## 2026-11-22 — The tap measure tolerates one pixel, not two (#1209)

Why: the rim sat half a pixel in, so a 42 px control passed `tapMisses` while the documented tolerance is a pixel for whole-pixel hit testing.
Decision: the rim is at `min / 2`, each probe square ending on it: a box 43 across passes and 42 fails. The audit's own 0.5 px sub-pixel slack (`TARGET_TOLERANCE_PX`) is separate. The measure is pinned in `scripts/audit/a11y.browser.spec.ts`, its own vitest project (`audit-browser`) run by `make ci-e2e`, never by ci-unit or ci-db (no browser there).
Consequence: audit counts rise on controls of 42 to 43.5 px; #1218 regenerated `docs/perf/baseline.json` under this measure (`target < 44 px` 71 to 173), and the tap-target PR (#1210 PR B) brings that count down.

## 2026-11-22 — The last small targets are fixed by their cause, read off the hit test (#1210)

Why: PR A grouped the 71 remaining nodes by audit kind as "wrapped rows"; the hit tests said otherwise: a chip scroller clipping its chips' areas, a strip painted over each lock, a stretched FormField label taking a narrow field's tap box, a join's 1 px overlap, side-by-side btn-sm 4 px apart, list rows of btn-xs.
Decision: `main.css` owns touch sizes (fields 44 px wide, joined btn-sm segments 44 px plus the border, `tap-row` 44 px tall); spacing between two controls is a `pointer-coarse:` gap or margin at the call site, so a fine pointer's layout is unchanged; fixes with no visible effect (`self-stretch`, `items-start`) apply at every width.
Consequence: the demo's `target < 44 px` is 0 under #1209's one-pixel measure (173 before). A wrapping row of btn-sm chips is `chip-row` (rows 10 px apart on touch, since a btn-sm is 35.2 px there); a btn-xs row needs more and has none yet. A new node is diagnosed from its `lands on`, not its kind name.

## 2026-11-22 — An h2 session collected undestroyed aborts the process; every one is destroyed and observable

Why: a `make ci-db` worker died with SIGABRT in `outbound-fetch.spec.ts` after every test passed: `node::Assert` from `Http2Session::~Http2Session()`, run by V8's weak callbacks in a minor GC (crash report node-2026-11-22-163347). The destructor CHECKs `!is_in_scope()` and `current_nghttp2_memory_ == 0`; the run was Node 22.20.0, which lacks 22.23.2's http2 fixes to exactly those (CVE-2026-56846, session memory accounting; CVE-2026-56848, RST deferred while in scope). The specs' h2 servers destroyed sockets but never sessions.
Decision: every client session `dial` builds is published on `H2_SESSION_CHANNEL` (`outbound-dial.ts`, diagnostics_channel, free without a subscriber: Node's `http2.client.stream.created` misses a session that ends before its request); `outbound-fetch.spec.ts` holds every fetch to a destroyed session at settle and pins the four exits (timed out between dial and request, a session error after the answer, an answer refused unread, each redirect hop). The specs' h2 servers destroy their sessions before `server.close()`.
Consequence: no client path leaked; the fetcher needed no change. The crashing run was Node 22.20.0, the Mac's mise global, which devkit's `node_toolchain.sh` accepted under its old major-only check (owner 2026-11-13); devkit #508, pinned here by #1219, made that check exact against `.nvmrc`'s 22.23.3. `--report-on-fatalerror` writes nothing on a CHECK failure (node::Assert prints the native and JS backtraces to the worker's stderr, which Vitest pipes through), so it was not added.

## 2026-11-25 — The mask editor and colour field are client modules written afresh (#1225, PR A)

Why: the relicense needs no upstream-authored line in the tree; `public/js/mask-editor.js` and `color-multiselect.js` were mostly upstream's, and both were on plain_js.conf's debt list.
Decision: rewritten from their behaviour as `views/assets/page/mask-editor.ts` and `color-picker.ts`, names in `page-contract.ts`. The colour field's pills and count are server-rendered for every colour and only shown or hidden by the module (no node built from a value); its listeners are all delegated on the document. The editor uses pointer events with `touch-none`, paints a stroke as discs a third of a radius apart, and ends at the dialog's `close`.
Consequence: closing the editor by Close, the backdrop or Escape no longer leaves the pencil disabled (the old promise never settled). Ids and data attribute names are unchanged, so the specs read the same markup. A page cached before the deploy still imports `/js/mask-editor.js?v=<old id>`, which its own build's precache answers (an older copy is kept, and deleted on read only once its build has no installed precache: 2026-11-13, #656), so its pencil keeps working until the page is renewed; no shim.

## 2026-11-25 — Closet is MIT; every inherited line was rewritten first (#1225)

Why: the owner decided Closet becomes MIT and drops every reference to where it began; only a copyright holder can relicense, so no inherited expression could stay. `make upstream-check` (`scripts/ci/upstream_lines.sh`: `git blame -w -M -C -C -C`, so a copy from any file of any commit counts, a line whose author email is not the owner's, with a letter or digit; the lockfile and drizzle-kit's generated snapshots skipped; then `scripts/upstream-rewraps.ts`, since blame matches whole lines: an owner line of 40+ characters found in any upstream blob, whitespace and line breaks ignored, counts too, which catches a formatter's split or join and text kept inside a new wrapper; no `.git-blame-ignore-revs`, as the squash-merged history has no format-only commit) measured 1,680 inherited lines in 67 files on origin/main (544 the AGPL text itself); PR A (#1226) had already replaced the two plain-JS modules.
Decision: every substantive inherited line is rewritten from what it does, or deleted (DESIGN.md, the colour field's never-shown swatches, the Handlebars prettier override, two .vscode files, and the frozen MikroORM migration tree, verbatim upstream SQL: `test/support/legacy-database.ts` builds the same legacy database from `drizzle/0000_baseline.sql` and the fifteen `mikro_orm_migrations` names, since the runner judges it by those rows, and the three `@mikro-orm/*` devDependencies go); `LICENSE` is MIT (`Copyright (c) 2026 kashhq`), as are package.json and the image (`/app/LICENSE`, `org.opencontainers.image.licenses/source/revision`, asserted by `smoke-image.sh`). 204 inherited lines are facts with one possible form (a Dockerfile instruction, a schema key, a package and its range, a one-word label, a month's name, an API call as its library spells it, icon path data) and are listed in `scripts/ci/upstream_exempt.txt` with their reasons; a stale entry fails the check.
Consequence: `make upstream-check` reports 0 at the relicense commit (minutes, so in no tier; run it on any change that brings in outside code). Git history is not rewritten: commits before the relicense keep the original AGPL licence, and the tree from that commit on is MIT. `make docs-check` refuses the original project's name anywhere in the tree, this file included.

## 2026-11-25 — A release names a shipped commit: v<x.y.z>, GHCR <x.y.z> and <x.y>, kept by the prune (#637)

Why: the owner wants a first 0.1, but 2026-10-13 retired semver, `v*` triggers and date image tags, `package.json` said a frozen `0.5.1`, and the prune keeps only 10 `sha-*` images, so a 0.1 image would be gone within days while README pinned strangers to the moving `latest`.
Decision: a release is a pointer to a ship, never a build (amends 2026-10-13 to "no semver image builds or triggers"). `make release VERSION=x.y.z [SHA=] [DRY_RUN=1]` (devkit `release_tag.sh`, run by the owner) tags an already-shipped commit `v<x.y.z>`, adds GHCR tags `<x.y.z>` and `<x.y>` to its `sha-<7>` digest and opens a GitHub Release of the squash titles; `registry_prune.sh` keeps any release-tagged image. `APP_VERSION` stays the bare sha7 (/about, MCP server info and the error tracker read `config.release`; the OpenAPI `info.version` is `v1`). `package.json` and the lockfile say `0.0.0` (private; nothing reads it) and `make release-check` fails on a second app version. `/api/v1` is unfrozen until a native client ships. README's quick start stays on `latest` until a release tag exists; pinning it to `:<x.y>` is the release procedure's second step (docs/operations.md, Release identity).
Consequence: the owner cuts 0.1.0 with `make release VERSION=0.1.0` after the 0.1 epic (#631) closes, then the README pin follows in its own PR. `scripts/smoke-image.sh` swaps README's image line by pattern (any tag), so it boots the build either way and cannot catch a pin to a tag that does not exist yet.

## 2026-11-25 — A split inherited line matches one whole upstream line, never the blob text (#1236)

Why: joining up to three adjacent owner lines and searching the line-break-free blobs flagged 46 coincidental runs (`<button` / `type="button"`, `method: 'POST',`, a `node:crypto` import), since any three short lines reach 40 characters and boilerplate sits next to boilerplate upstream too; it also scanned the corpus up to three times per line.
Decision: `scripts/upstream-match.ts` keeps the single-line rule (a core of 40+ found anywhere in the blobs) and lets a run of 2 or 3 lines count only when they are adjacent in the file (line numbers rising by 1) and their joined core equals the core of one upstream line (a `Set`). The single-line search is one pass over the blobs, needles indexed by their first 40 characters.
Consequence: a run broken by a punctuation-only line (`}, {`, not in the owner-line input) is not joined; that split is left to blame and review.

## 2026-11-25 — A spent destination budget drops a new trip's place, never the trip (#863, #861)

Why: with a picked place, Save charged `WEATHER_LOCATION_LIMIT` first and answered 429 with nothing created once it was spent, on the page and the API; with WEATHER_ENABLED off a posted place was still stored and charged.
Decision: `addTrip` takes a `PlaceAsk` (the place and a `charge` the route builds from the request's budget, `withinLimit`, or none without weather: `newTripPlace`); the place's label always names the destination, and the create's transaction asks `locate` only after its insert, so a clientId retry or a 410 spends no slot. Unlocated, it answers why: `placeUnlocated` `budget` (the page's `?created=later` toast) or `no-weather` (coordinates never stored there).
Consequence: a create never fails for the budget; the place is set later from the trip page or PUT /trips/{id}/destination, which still answer 429.

## 2026-11-25 — A known wash time never replaces a timeless one; the keyword split is one fixed set (#903)

Why: markWashed let any known instant replace a same-day wash stored without one (#793), so a 09:00 wash posted after a timeless one (really 21:00, say) counted the 19:00 wear after it. The SQL keyword fold split on `[[:space:]]`, which follows the collation: it worked for U+00A0 only because `pg_unicode_fast` reached the regex, and still differed from JS `\s` on U+FEFF and U+0085 (#789).
Decision: `knownAfter` (`src/wardrobe/availability.ts`) is the one same-day ordering: after only with both instants known. `wornSinceWash` and `washMoves` use it; markWashed's update is washMoves' SQL twin, held to `WASH_MOVE_CASES`. `WORD_SPACES` (JS `\s` plus Unicode White_Space, pinned by a unit test) builds both the JS split and the SQL bracket.
Consequence: a timeless same-day wash stays until a later day, so that day's later wears stay uncounted (the safe side). Select mode's Mark washed counts only archived ids as skipped (#819); `washGarments` returns and logs each reason, a foreign and an unknown id as one `unseen`.

## 2026-11-25 — The CSP allows no inline script: behaviour is a data-\* name a head module reads, and the importmap is a hash, not a nonce (#672)

Why: `script-src 'unsafe-inline'` let any escaping miss run; `base-uri` and `form-action` do not fall back to `default-src`. The issue asked for a per-response nonce, which breaks what the app relies on: a tab root renders byte for byte the same (stale-while-revalidate's compare), a page's ETag hashes its body (#708), and the worker's confirming 304 lays the new headers over the stored body (`confirmedHeaders`), so a new nonce would block the stored copy's scripts. A boosted navigation keeps the first load's CSP, so a nonce works only through htmx's `inlineScriptNonce`, which stamps any script a swap carries, an injected one too.
Decision: no `on*` attribute and no executable inline script. The importmap, the one inline script, is allowed by its `sha256` (`csp.ts`, fixed per build). That meets the issue's nonce criterion in substance: no `'unsafe-inline'`, and the one inline script is pinned by hash. A page's per-visit setup is a `data-page-module` element that `page-mount.ts` mounts once per element on `htmx:load`; a mount whose effect belongs to the server's render (the photo sheet opening after a rotate, the flags, a saved share) is `once(...)` and drops its marker as it runs, so a history restore never repeats it; a one-line handler is a delegated `data-*` action (`actions.ts`), a sheet's Cancel included (a `type="button"`, never a dialog form, which nested in the sheet's form would be dropped and submit it). htmx runs no script from a swap (`allowScriptTags: false`, `allowEval: false`), data included, so no `<script>` sits outside the head: the recap's island is an attribute and the sign-in page's schema.org data is in the head. The importmap's text is made once, by createApp, and that one string goes to the CSP and to every page (`ViewContext.importMap`). Adds `base-uri 'self'; form-action 'self'; object-src 'none'`. Overturns AGENTS.md's "one-line inline handler reading data-_".
Consequence: ESLint, guards.conf `@importmap` and `expectFullPage`/`expectFragment` refuse an inline script or `on_` attribute; every Playwright scenario fails on a CSP violation (`fixtures.ts`). Accepted, no code for either: an older build's open document lacks `actions.ts`and`page-mount.ts`, so a boosted tap into a new build's page has no actions or mounts until the update toast's reload heals it. The reverse, offline: the page cache is shared across builds (`PAGES_CACHE`; `servedCopies`in`src-sw.ts` serves an older build's copy while its precache is installed, #656), so a new document can boost into a page an older build stored, whose inline handlers and modules its CSP refuses (photo pick, copy, plan occasion, filter reset do nothing); it heals once online, when the activation refresh (`refreshOlderBuildPages`) or the next visit fetches the page again.

## 2026-11-25 — The order mail's owner is a stored id, adopted once, moved only by the CLI (#976)

Why: the boot found the owner by `ORDER_MAIL_OWNER`'s email every time, so after the owner was deleted or renamed, whoever registered the old address became the owner at the next restart (the 706 entries' known gap).
Decision: `order_mail_owner` (0071), one row, `user_id` nullable with ON DELETE SET NULL: a deleted owner leaves a null row, never "no row", so no boot re-adopts. With no row the boot adopts the email's account in one statement (`on conflict do nothing`, then a re-read), only when `order_email` is empty or `order_item` is that account's alone (a deletion keeps the emails, cascades the items). The address never decides identity after; a mismatch is one warning. The owner moves only by `npm run order-mail:bind-owner -- --confirm` and a restart; the poll checks the row still names its id. Rejected: a flag on `user` (deleted with the account) and rebinding on a changed `ORDER_MAIL_OWNER` (guesses intent).
Consequence: a missing owner stays what 706 made it: the order mail off, the optional `order_mail_owner` check down with readiness 200 (as `cutout_queue` and `trusted_proxies`), plus an `order_mail_owner_missing` gauge (1 missing). Emails with no item are refused too: that is exactly what a deleted owner leaves, and nothing dates an account (`order_email` names no user, `user` has no `created_at`; adding one now would leave every pre-0071 account undated, the only ones that can lack a row), so such an install runs the CLI once.

## 2026-11-25 — file.shareable_id is dropped: a photo has no public id (#960)

Why: since #669 the share preview is keyed by the shared garment's or outfit's own `shareable_id`; the file column was minted on every upload and read by nothing.
Decision: migration 0072 drops `file_shareable_id_unique` and the column; `NewPhotoRow` and `newPhotoRow` lose the field. `/file/watermark/:id` resolves only a shared item's id.
Consequence: rolling back is the down steps in docs/operations.md (Rolling back past 0072): a nullable column is enough for the older image. Fixtures that insert into `file` take no share id.

## 2026-11-25 — The API's public link is absolute on SITE_URL and shown only to whoever may stop it (#959)

Why: every other URL in a resource (photos, `Location`) is relative because the client fetches it from the server it talks to; a share link is sent on to someone else, and a device reaching the server on a tailnet or LAN address would resolve a relative one to a host the recipient cannot open. The page shows the link only in its "Shared publicly" panel, to the owner and a MANAGE grantee.
Decision: `publicShareUrl` on Garment, SyncedGarment, Outfit and SyncedOutfit is `publicShareUrl(SITE_URL, ...)` (`share/urls.ts`, also the panel's and the page's og:url), absent while not shared and for a VIEW grantee (GET from `access.canManage`, the feed from `managesWardrobeSql`, a subquery of `garmentsByIds`, no statement more). `PUT`/`DELETE /{garments,outfits}/{id}/share` call `setGarmentPublicShare` / `setOutfitPublicShare`: PUT answers `{ publicShareUrl }`, DELETE a 204 shared or not. List items carry no link; MCP answers none (`publicShareUrl: 'omit'`): sharing publicly is the person's act.
Consequence: a write to `shareable_id` is an UPDATE of the root row, so the sync trigger resends the item; a VIEW grantee is resent the garment unchanged. A changed SITE_URL changes every link a client holds at its next resend only.

## 2026-11-25 — A grant change resends the wardrobe through the cursor, never through its rows (#959)

Why: a grantee's garment carries `publicShareUrl` only under MANAGE, but a share's permission lives on `wardrobe_share`, which is not synced: raising a VIEW share (an invite folded in) or revoking MANAGE and sharing again as VIEW moves no garment's revision, so the feed never resent what the device holds.
Decision: the cursor keeps each wardrobe's grant (`g`: `OWN`, `VIEW`, `MANAGE`, read in the wardrobes statement, no statement more) and reads a wardrobe whose grant differs from its start, the path a share new to the cursor already takes (revocation is the same mechanism: the wardrobe leaves the list and its position the cursor). The old position is still checked for expiry. Rejected: touching the owner's garments on a share write (a synced write, an owner lock and a revision for every device of the owner, for one grantee's view) and folding the share's own revision into each row's (every keyset branch would join the share).
Consequence: a grant change costs that grantee one resend of the wardrobe; a cursor answered before `g` resends every wardrobe once, which also delivers the links this release added to rows synced before it. A new field shaped by access belongs to the grant, not to a revision.

## 2026-11-25 — `make upstream-check` defines upstream by ancestry, not by author (#1234)

Why: it counted every commit not authored by the owner's emails as upstream. A Renovate or contributor commit after the fork would have put the owner's own code in the rewrap corpus (most owner lines would match) and counted its lines as inherited.
Decision: upstream is the fork point and its ancestors. `scripts/ci/upstream_base` holds the full sha (`037e423`, the parent of the owner's first commit), read by `upstream_lines.sh` and `upstream-rewraps.ts`. A blamed line is upstream when its commit is in `git rev-list <base>`; the rewrap corpus is the blobs of those commits. A post-fork line by an email outside `OWNER_EMAILS` is the owner's responsibility: reported as `post-fork <n> <file>` and a total, never failing. The guards are a shallow clone and a base sha missing from the clone; `scripts/upstream-lines.spec.ts` runs the script over a scratch repo.
Consequence: a different fork point means editing that file; the owner emails now only classify the report.

## 2026-11-25 — A request for a Host that is not this site is a 421 (#702)

Why: the same-origin check compares Origin with the request's own Host, so a DNS-rebinding page (attacker.example resolving to the server) passed it on every surface.
Decision: one root onRequest hook before it (`allowed-host.ts`) allows `SITE_URL`'s host, `ALLOWED_HOSTS` entries and loopback at any port (HEALTHCHECK, smoke, dev, Playwright, inject), judged on `request.host`, case-insensitive, 80/443 as no port, any other port exact; no Host at all (HTTP/1.0) is refused too. The answer is a 421 sent by the hook with one `text/plain` line naming `ALLOWED_HOSTS` and `SITE_URL` (never the host asked for), not an `HttpError`: the error handler writes a problem or a page, and a new problem `code` would change the OpenAPI contract. Logged by the access line plus one warn per distinct host (the first 20 a boot).
Consequence: the twin's name is not in config, so it is not derived: every name a client, gate or scraper uses (Caddy passes the original Host) must be in `ALLOWED_HOSTS` before a deploy, or that door is a 421; a production boot whose only host is loopback (the default `SITE_URL`, no `ALLOWED_HOSTS`) warns.

## 2026-11-25 — Playwright is held by a time budget, not a scenario count (#725)

**Why:** the "ten scenarios, a new one replaces one" rule (2026-10-13) had drifted from the tier (eleven specs ran, using about 19 s of a 180 s budget) and blocked #993's PWA-off project.
**Decision:** owner chose a time budget: `ci-e2e` stays at or under 180 s (`E2E_BUDGET_SECONDS`, devkit's tier guard). A scenario earns its place by what only a real browser shows; behaviour still goes to `test/integration/`. No script counted scenarios, so nothing was removed; `E2E_FLOOR` stays (it guards against specs silently disappearing).
**Consequence:** new scenarios no longer replace old ones; the budget is the cap. Unblocks #993.

## 2026-11-25 — A share's scope is a capability table; `?ownerId=` is share-aware only by schema (#680)

Why: what a share covered was implicit in which pages read `?ownerId=`; owner-only pages ignored it and showed the grantee's own outfits, calendar or trips under the owner's address.
Decision: `CAPABILITIES` (`sharing/access.ts`) names what each role grants (`view`, `manage`, `launder`, `private`, `own`; OWN all, MANAGE all but `own`, VIEW `view`); a call's need is one, `managesWardrobeSql` its SQL form. A route is share-aware exactly when its querystring declares `ownerId` (the root onRoute `markShareAware`); any other signed-in page answers a foreign `?ownerId=` `NotFound('wardrobe')` from the root session hook, reading no share. Rejected: a guard per owner-only plugin (each new page would have to remember it).
Consequence: a link carrying `?ownerId=` onto an owner-only page 404s; a page that should serve a grantee declares OwnerQuery and goes through the resolver. `launder` and `private` take effect in #680's next two PRs.

## 2026-11-25 — Registration is a mode, closed after the first account by default (#670)

Why: `DISABLE_REGISTRATION` defaulted to false, so a fresh install exposed to the internet let anyone create accounts after the first.
Decision: owner chose `REGISTRATION=first-user|open|closed`, default `first-user`; `DISABLE_REGISTRATION` is read for one release as `closed`/`open` with a boot warning, and a disagreeing pair is a ConfigError naming both (letting either win could open a sign-up the operator closed). One `RegistrationGate` (`src/web/auth/registration.ts`) answers the routes' hook and the login and invite pages' link. A first-user insert takes `pg_advisory_xact_lock`, then checks for an account, then inserts, as separate statements (#189: a statement's snapshot predates its lock wait).
Consequence: a refused sign-up is today's 302 to login, with `?registrationClosed=1` for the notice. The gate's latch is per process and never re-opens without a restart. A second member joins through a temporary `REGISTRATION=open`; there is no CLI. Specs and Playwright run `open`. Homelab's compose must replace its `DISABLE_REGISTRATION` line, not add `REGISTRATION` beside it.

## 2026-11-27 — devkit stays private; the README documents the stranger's path (#695)

Why: the README's Development steps assumed `../pgvault-dev` and devkit, neither public. A fresh clone with no `devkit/` builds and boots against a plain `postgres:18`, but `eslint.config.mjs` and `vitest.config.mts` import `./devkit/lint/*`, so lint, typecheck and every Vitest tier fail.
Decision: owner chose to document, not decouple. README says the `make` targets, hooks, lint, typecheck and Vitest are the owner's, lists what works (`npm ci`, `build`, `start:dev`, `format`), and replaces pgvault-dev with `docker run postgres:18`.
Consequence: a contributor's PR is checked by the owner's gate, not by their checkout. Do not make the configs tolerate a missing devkit to widen that list.

## 2026-11-27 — Price and notes are read only through `privateColumns(role)` (#680)

Why: owner decision 2026-11-25: a garment's price and notes are never a VIEW grantee's. Each garment reader picked its own columns, so hiding them at the mappers would leave every new reader one forgotten field from a leak.
Decision: `src/web/wardrobe/private-fields.ts` is the only file naming `garment.price` and `garment.notes` (`guards.conf @garment-private`). Readers ask by role (`privateColumns`, `priceJsonPair`, the feed's `privateColumnsWhere`); without `private` the fields are not selected, so every answer leaves them out (absent, never null). A VIEW keyword search silently ignores the notes and is unranked (coordinator decision 3). Rejected: stripping in the mappers (the row still held them; a new mapper could pass them on).
Consequence: share-aware readers take a `WardrobeRead` (`{ ownerId, role }`), not an owner id. A downgraded share is resent by the feed without them (`g`, #959); a cached offline page shows the old body until it revalidates (accepted, plan comment). Detail: `src/web/sharing/reference.md`.

## 2026-11-27 — A MANAGE partner does the laundry: wears and washes are `launder`, the record stays `own` (#680)

Why: owner decision 2026-11-25 (a): the household's MANAGE partner marks wears and washes; until now every wear surface asked `isOwner`.
Decision: Wore today, Washed, `/laundry?ownerId=`, `needsWash`, Mark washed and their API and MCP twins authorize `launder` in the domain functions (`washGarments` takes the wardrobe's `ownerId`). A partner's wear or wash is the owner's row under the owner's lock; no actor column (no migration), the `logOp` line names who. They see the wash state only (`garmentContext`'s `laundry`); the wear count, cost per wear, away and calendar-entry wears stay `own` (coordinator decisions 1, 2). A queued tap's path carries the owner's `?ownerId=` (`SHARE_AWARE_KINDS`), and its replay is authorized again. Rejected: a laundry-only route family (two writers for one record).
Consequence: a downgraded or revoked partner's queued tap fails (403, 404) with its reason, never saved. A new wear surface asks `can(role, 'launder')`, never `isOwner`. Detail: `src/web/wears/reference.md`, Shared laundry.

## 2026-11-27 — Legacy share ids are stopped: nothing is public until Share (#964)

Why: 0064 kept every `shareable_id` minted at insert (2026-11-14), so every garment and outfit made before it was public until its owner found and stopped it.
Decision: owner chose (b): migration 0073 nulls every garment and outfit `shareable_id`, under the owner lock (0053's statement), so the sync triggers bump each stopped row's revision and the feed re-sends it without `publicShareUrl`. Rows already unshared are untouched. Rejected: keeping the ids (a), or a marker for post-0064 shares (none exists).
Consequence: every link already sent is a 404, ones shared since 0064 too, and their watermark previews. The ids cannot be restored; an owner re-taps Share and sends the new link. Rollback is restoring a backup, not reverting the migration.

## 2026-11-27 — The app names the agent, not "Muse" (#1281)

Why: "Muse" is a Meta product (Muse app, Meta Model API), and Closet is agent-agnostic: any MCP client runs suggestion rounds over /mcp.
Decision: no brand. Copy names the agent from its token's label (`agentName`); with none the fallback is "your agent" (`museName`, mid-sentence). A sentence-initial string has an `_UNNAMED` key ("Your agent has ...": Today's cards, the round push) rather than a capitalised or string-munged fallback. `/auth/tokens` lists Claude Code, Claude and Meta's Muse as clients; `copy-voice.spec.ts` fails on any lang.json value saying Muse except that one.
Consequence: a new agent-facing string with a `{agent}` at its start needs an `_UNNAMED` twin. Keys, files, `muse_round` and the push setting's column keep their names until #1282; API/OpenAPI descriptions still say Muse until then.

## 2026-11-27 — Muse is gone from the code, the schema and the API (#1282, rename part 2)

Why: #1281 took the brand out of the copy; leaving it in identifiers, file names, i18n keys, MCP and OpenAPI text and the schema kept it one grep away and in every agent-facing description.
Decision: `muse` is `agent` throughout (`AgentPick`, `agentRound`, `suggestingAgentName` for `museName`, i18n `agent.*`, `agent-cards.tsx`, `agent-*.spec.ts`). Migration 0074 only renames: `muse_round` is `agent_round` with its sequence, key, foreign keys, check and indexes, and `user_device.muse_rounds` is `agent_rounds`; no trigger, function or view named them. The `/api/v1` wire names follow (`fromAgent`, `agentNote`, Today's `agent` card, the push setting `agentRounds`): the API is pre-0.1 with no shipped client, so a stable brand-free spec beats a legacy alias. Test tokens named Muse are "Stylist". Shipped migrations 0040-0044 keep their names and bodies.
Consequence: only `lang.json`'s "Meta’s Muse" (one MCP client among others), `copy-voice.spec.ts`, dated decisions/reports and migration history still say Muse. Rollback of 0074 is the inverse renames; the old code needs the old names, so roll back code and migration together.

## 2026-11-27 — Agents reach Closet only over MCP; phones attach with OAuth (#681)

Why: owner decision on #681: Closet stays agent-agnostic (no server-side runner tied to one vendor), and a household member with only a phone must be able to ask an agent and to connect one.
Decision: (b) first: an `agent_request` row (synced, the asker's), asked from Today, a need, a trip or a garment (queued offline as outbox kind `request`), listed, claimed (30-min lease) and answered by any of the asker's agent tokens over MCP, with a push on answer. Then (a): OAuth 2.1 for `/mcp` per the MCP 2026-07-28 authorization spec: discovery on the public MCP host, Client ID Metadata Documents only (no DCR), a consent page on the tailnet-only `SITE_URL` asking email and password (no session read or set), PKCE S256, `resource` bound to `MCP_PUBLIC_URL`; an OAuth grant is a kind `mcp` `personal_access_token` row with a 1 h access token and a rotating refresh token. Rejected: a vendor-specific runner; DCR (deprecated, a spam surface); a public sign-in page; a separate OAuth token table (it would split the agent's identity).
Consequence: the gate forwards four more exact routes. Nothing an agent calls needs the tailnet (`/mcp`, the token endpoint and the discovery documents are public; the client metadata is fetched from the internet); only the person's one-time consent sheet needs Tailscale. Owner answers 2026-11-27: an answered request's push reuses the rounds' toggle; OAuth connections idle out after 90 days (static tokens never); a reused refresh token revokes the connection, no grace (OAuth 2.1 reuse detection). Design and issues #1285-#1293: `docs/plans/2026-11-27-mcp-oauth.md`. `/auth/tokens` copy stays with #1281.

## 2026-11-27 — The reminders form still accepts `museRoundsOn`

**Why:** the muse -> agent rename (#1296) renamed the AutosaveForm field `museRoundsOn` to `agentRoundsOn`. The service worker keeps serving the older build's cached pages offline until `WARM_PAGES` refetches them (`src/web/shell/AGENTS.md`, Updates), and no stale-form marker exists, so such a page posted the old name and silently turned round notifications off (#1297).
**Decision:** `POST /push/reminders` accepts both names (`RemindersBody`, `src/web/push/routes.tsx`); the new one wins. Spec: `push-reminders.spec.ts`.
**Consequence:** delete `museRoundsOn` once no cached or open page can predate the rename (a few weeks after 2026-11-27, once the installed PWAs have refetched).
Superseded 2026-11-27: the owner dropped the alias; no clients exist.

## 2026-11-27 — agent_request's garment is a soft reference; its moves read, judge, then write (#1285)

Why: the plan's `garment_id` FK `ON DELETE SET NULL` breaks a shared subject: a grantor deleting their garment would set null on the grantee's synced `agent_request` row without the grantee's owner lock, which the sync triggers refuse, so the grantor's delete would fail.
Decision: `garment_id` has no foreign key (like `garment.suggested_by_token_id`), and every read joins the garment only while the asker still sees it. Trip and need stay FKs (always the asker's own). Each move is one `ownerTransaction`: the row `FOR UPDATE`, the pure `requestMove` (src/wardrobe/agent-requests.ts), then one UPDATE guarded by the judged status, so refusals name their reason exactly. withdraw and seen twice are `changed: false`, not errors.
Consequence: a key from any synced row into another account's rows must be soft (src/db/AGENTS.md). `PAGE_WRITES`/`MCP_WRITES` lines land with #1286/#1287: the parity spec refuses a line whose route or tool does not exist yet.

## 2026-11-28 — The outbox queues a create: "Ask your agent" (#1286)

Why: frontend-pwa.md disables unreachable writes, and #178's exception covered only set-state taps (wears, washes, ticks); an ask typed on a phone offline would be lost to the disabled sheet, and a request is a create with nothing to conflict with.
Decision: outbox kind `request` (`QUEUEABLE_ROUTES.request = '/requests'`). Every ask is its own record, its sheet's region key and its `clientId` (`request:garment:41:<clientId>`; `requestTarget`): the page mints the `clientId` into the sheet's form at each tap (`mintAsk`), so the live post and its replays carry one id, and `insertRequest`'s `(owner_id, client_id)` arbiter stores it once (a replay of a stored one answers 204 `unchanged`). Withdraw and Got it stay `data-needs-network`. Whether an agent is connected is said on Today's card and the request's pages, never in the sheet, so the pages holding it (the Wishlist, a tab root) stay byte-stable.
Consequence: a future queued create follows this shape: a client-minted id in the form, a key per id prefixed by its region's (a copy that never saw the tap finds its pending ones by that prefix, `requestRegionKey`), a unique-constraint arbiter on the server, never a key that collapses two creates.

## 2026-11-28 — A request's text is measured as stored: CRLF to LF, then trimmed (#1286)

Why: a form sends each textarea line break as CRLF while its `maxlength` counts it as one, and the route schema checked `maxLength` before trimming, so a near-limit multi-line ask passed the sheet, got a 400, and queued offline its replay failed and the text was lost.
Decision: `storedText` (src/wardrobe/agent-requests.ts) normalizes CRLF to LF and trims; `checkedText` in `transitionRequest` is the one length check of the body and the answer, on every surface. The route schemas bound only what is sent (`REQUEST_BODY_SENT_MAX`, twice the limit).
Consequence: any other textarea with a `maxlength` and a server-side length bound has the same trap: measure after normalizing, in the domain writer.

## 2026-11-28 — A form's CRLF is LF before any schema counts it (#1318)

Why: a browser posts each textarea line break as CRLF while `maxlength` counts one character, so every route schema's `maxLength` refused a multi-line note at its limit (#1317 found it for requests; care notes and style notes had it too).
Decision: one place normalizes: a root preValidation hook for urlencoded bodies and `formParts` (src/web/form-body.ts) for multipart text fields (files untouched). JSON bodies (/api/v1, /mcp) are excluded: a native client sends the text it means, and its length is what the schema counts. `storedText` is a trim.
Consequence: a feature never normalizes line breaks itself. A multipart reader uses `formParts`, never `request.parts`.

## 2026-11-28 — OAuth discovery ships switched off by MCP_PUBLIC_URL (#1289)

Why: the plan's discovery (A1) lands before the consent page (#1290) and the token endpoint (#1291), yet its Authorization Server Metadata must name both.
Decision: OAuth is on exactly when `MCP_PUBLIC_URL` is set; nothing sets it until homelab's #1293, after #1291. Off, every OAuth name is a JSON 404 on the `oauth` surface; `/.well-known/openid-configuration` is one always, so `assignSurface` admits that path beside `/.well-known/oauth-*` and `/oauth/token` (the plan named only those). The `/mcp` 401 adds `resource_metadata` and `scope` only when on; `error="invalid_token"` waits for #1291's expiry.
Consequence: setting `MCP_PUBLIC_URL` before #1291 points clients at endpoints that 404 (`src/web/oauth/AGENTS.md`).

## 2026-11-28 — The OAuth consent redirects only with its outcome (#1290)

Why: a Client ID Metadata Document is self-asserted, so its `redirect_uris` are whatever its author wants (`evil.example`); a GET error that 303'd there after the URI "matched" would bounce a tailnet user off Closet's origin with no consent shown.
Decision: only the POST's outcome redirects (a code, or `access_denied`); a GET refusal after proof is a 400 page with a "Return to <host>" link the user taps (`ConsentErrorPage`), and before proof a 400 page with no link. Every answer is `no-store`; the POST reads no session (`config.sessionless`). A grant's client is `personal_access_token.oauth_client_id` (0076), read now by the cap check, written by #1291's mint.
Consequence: no `/oauth/authorize` path calls `reply.redirect` but the POST's two outcomes; #1291's token endpoint answers JSON, never a redirect.

## 2026-11-28 — OAuth refresh: a family table, no grace period, one-attempt codes (#1291)

Why: the design kept one `previous_refresh_token_hash`, so presenting generation N-2 read as unknown and the grant survived (#1295); and two refreshes racing on one token cannot be told from a thief replaying a stolen one.
Decision: `oauth_retired_refresh_token` holds every refresh token a grant retired, written in the rotation's own statement; any of them presented revokes the whole grant, two racing refreshes included (owner-approved on #1336). A code is one attempt: its claim commits whatever refuses after (verifier, client, redirect, resource, password changed, Agent Access full), and a used code presented again revokes the grant it minted.
Accepted risk: RFC 6749 4.1.2's replay revocation lets whoever holds a leaked code end the grant (a denial of service, never access); the code lives 2 minutes and travels only to the proven redirect. Likewise a client that loses a rotation's answer reconnects.
Consequence: a grant's audience is its kind (`mcp`), so a second resource needs an audience column checked at exchange, refresh and authenticateToken. `expired` never spends `BEARER_REFUSAL_LIMIT`. The family prune drops only revoked grants' rows.

## 2026-11-28 — The OAuth code exchange locks the account before the code (#1291)

Why: the exchange claimed the code row, then mintToken locked the user row; deleting the account locks the user row, then its cascade takes the codes. Racing, the two deadlocked (40P01, one side a 500).
Decision: `exchangeCode` locks the code's account FOR UPDATE in a statement of its own (`lockCodeAccount`), then claims the code; the claim still commits whatever refuses after. An expired access token at /mcp stays uncharged but is logged once per address per BEARER_REFUSAL_LIMIT window (`RefusalSummaries.logsOwnLine`); an OAuth grant idle past OAUTH_IDLE_DAYS no longer counts against MAX_ACTIVE_TOKENS nor as a connected agent ("Ask your agent"), and Agent Access lists it as expired.
Consequence: a new writer of `oauth_authorization_code` takes the user row first; the interleaved spec in `oauth-token.spec.ts` (deletion queued before the exchange) deadlocks on the old order.

## 2026-11-29 — Tailnet-only OAuth consent holds with the Claude app (#1293)

Why: the design put consent on the tailnet-only `SITE_URL` while discovery, the token endpoint and `/mcp` are public on the gate; no spec forbids an authorization endpoint on another host, but only a real client could prove one accepts it.
Decision: kept as designed. Owner test 2026-11-29 (a Claude custom connector at the public `MCP_PUBLIC_URL`): Claude detected OAuth and CIMD from discovery alone, opened the consent page on the tailnet `SITE_URL`, the CSP's widened form-action let Allow's 303 reach claude.ai's callback, and the connection listed the wardrobe and answered an "Ask your agent" request with write access. #1293's fallback (a public consent page) is not built.
Consequence: this is the reference shape for agent access in the other household apps (a `mcp` capability, proposed); approving a new connection needs Tailscale on the approving device, using it does not. The consent page's desktop layout is #1342.

## 2026-11-29 — The centred layout owns its column (#1342)

Why: `centred`'s body only centred its children; each block brought its own `w-full max-w-xs`, so one that did not (an alert, the consent error's link, the offline content) sized to its content up to the 80rem frame, and the page's edges were as many as its blocks. The owner saw the consent page flush left and full width at 2000 px.
Decision: the body is the column, `--container-page-account` (28rem, the issue's) plus its 1rem sides, children stretched; the centred layout's `.input` is `width: 100%` in main.css (a `@layer utilities` rule, since daisyUI's layers outrank components), so the shared `Field` keeps daisyUI's 20rem on Agent Access; `ErrorAlert` and `Fieldset` have only centred callers and bring no width or margin.
Consequence: a centred page's piece never adds a `max-w-*`; a narrower block inside the column is a design choice to make in main.css, not per page. Phones are unchanged in kind (the column is the screen below 30rem).

## 2026-11-30 — Adopted PD-0011, PD-0012: discovery and the MCP_PUBLIC_URL switch (#1293)

Why: a `{}` from `/.well-known/*` reads as broken metadata to a discovering client, and PD-0012 makes `MCP_PUBLIC_URL` the one switch, a bad value a boot refusal.
Decision: the shell's `/.well-known/*` catch-all is a route that throws `NotServed` on the `oauth` surface (`src/web/shell/routes.tsx`, `onOAuthPath` in `src/web/surface.ts`), so any unowned well-known name is OAuth's JSON 404, and the exact OAuth names win over it. `mcpPublicUrlProblems` (`src/config.ts`) refuses a non-https URL, any path but `/mcp`, a query, fragment or credentials, a host the app does not serve, and an http `SITE_URL`, each naming the key; `oauthRoutes` logs the state it booted in. The 401, Protected Resource and Authorization Server documents were already met (#1289).
Consequence: `pages.spec.ts` and `oauth-discovery.spec.ts` hold the 404s and the 200s; `config.spec.ts` the refusals.

## 2026-11-30 — Adopted PD-0013, PD-0014: CIMD clients and a bound PKCE request (#1293)

Why: both PDs are closet's own design (#1290, #1291); the entry records that the code still meets them.
Decision: `clientIdUrl` and `readClientMetadata` (`src/web/oauth/authorize-request.ts`) hold the document-URL and schema rules; `fetchClientMetadata` fetches on every authorize only as `untrustedJson` (https, no redirect, 8 KB, 5 s, public addresses: `src/web/security/outbound-fetch.ts`). No registration endpoint or client table. PKCE is S256 only, `resource` must equal `MCP_PUBLIC_URL` at authorize and token, the token endpoint refuses client authentication with `invalid_client`, and every response carries `iss`.
Consequence: `authorize-request.spec.ts`, `outbound-fetch.spec.ts` and `oauth-token.spec.ts` refuse each case the PDs list.

## 2026-11-30 — Adopted PD-0015, PD-0016, PD-0017, PD-0018: the consent page (#1293)

Why: consent hands out a credential, so its origin, password step, defaults and redirects are each a PD.
Decision: met by #1290 and held by the owner test of 2026-11-29 (Claude app, consent on the private origin). `consent-routes.tsx` answers 404 on the MCP host and with OAuth off, every answer `no-store` and `same-origin`; the POST is `sessionless`, checks the sign-in's own `checkSignIn` and budgets, and trusts only the signed field (`consent-token.ts`, 10 minutes). Writes start unticked, the headline is the redirect host, and only the POST redirects (303), with `form-action` widened to that origin on the rendering response (`csp.ts`). The worker bypasses `/oauth/*` (`bypassesWorker`).
Consequence: `oauth-consent.spec.ts` (integration and browser) and `page-cache.spec.ts` hold them.

## 2026-11-30 — Adopted PD-0019, PD-0020, PD-0021, PD-0022: grants, codes, tokens and the token endpoint (#1293)

Why: a grant is an agent token with a second credential, and each rule is a PD.
Decision: met by #1291. A grant is a `personal_access_token` row with `oauth_client_id`, `refresh_token_hash` and `access_expires_at` all or none (check constraint), listed and revoked on Agent Access. Codes (`codes.ts`) are hashed, 2 minutes, password-fingerprinted and one attempt, with the account locked before the code. Access tokens last `OAUTH_ACCESS_SECONDS` (1 hour); refresh rotates in one statement into `oauth_retired_refresh_token`, any retired generation revokes the grant, idle expiry is `OAUTH_IDLE_DAYS` (90). `token-routes.ts` takes an 8 KB form body only, `no-store` RFC 6749 JSON, and charges only refusals to `OAUTH_TOKEN_LIMIT`.
Consequence: `oauth-token.spec.ts` covers each test the PDs name, including the N-1 and N-2 reuse and the deletion race.

## 2026-11-30 — Adopted PD-0023: the public MCP host is a gate (#1293)

Why: the bearer token is the only lock on the public endpoint.
Decision: the gate is the infra repo's `closet-mcp-gate` stack (homelab@bb2279c5, `stacks/closet-mcp-gate/`), held by `scripts/closet_mcp_gate_test.sh` there; devkit's `bin/mcp_oauth_probe.sh` (devkit#568) passes 19/19 against closet live. Closet's side: `servedHere` in `consent-routes.tsx` 404s the authorize path on the MCP host, and `TRUSTED_PROXIES` (`src/app.ts`) names the proxies in front of the app, the gate's among them.
Consequence: a new public route changes the gate's config, its test and its README with the app's route.

## 2026-11-30 — Adopted PD-0024: no agent vendor in the product (#1293)

Why: the agent was first named after a vendor's product (#1281).
Decision: met by #1281/#1282. `agentName` (`src/web/write-origin.ts`) is the credential's label, else "Agent", "<person>'s agent" or "your agent" (`agent.*` strings); `copy-voice.spec.ts` fails on the retired name outside Agent Access's list of clients. No schema or API name carries it.
Consequence: a deleted token's work renders with the generic noun (`agent-requests.spec.ts`).

## 2026-11-30 — Adopted PD-0025: an agent request is one state machine (#1293)

Why: two agents must never both hold a request, and moves spread over call sites forget the guard.
Decision: met by #1285-#1288. `src/wardrobe/agent-requests.ts` is the pure judge over `claim`, `answer`, `withdraw` and `seen` with a 30-minute lease (`CLAIM_LEASE_MINUTES`), one writer `transitionRequest` (`request-actions.ts`) shared by pages, API and MCP; `claim_agent_request` and `answer_agent_request` are write tools, absent for a read-only token; the push (`request-push.ts`) names the agent and carries the first line only.
Consequence: `agent-requests.spec.ts` and `mcp-requests.spec.ts` hold the race, the lease takeover, the revoked holder and the replayed ask.

## 2026-11-30 — Styling sessions: the owner's five decisions (#1359)

Why: a round is only a time range, so one agent's new work and a superseded plan, or two agents at once, blur into one flat inbox.
Decision: a session is a row the agent opens (`start_session`); every suggestion write requires its id and refuses without one (no Unsorted bucket). The owner's session actions are Set aside and Done only, owner alone like `decide`. A Today card per finished session replaces the round card; outfits stay under Outfits, badged. Owner dismissals stay global never-again across sessions; withdrawals (#1358) do not. Set aside the session writes the app's `session_set_aside` (like `withdrawn`: hidden from open lists, owner-undoable, not never-again, not told as feedback), never `not_now`: a batch turned down is not each item. Also decided: lone suggestions stay outside sessions, at most 5 open sessions, Done only once nothing waits, the feedback cursor stays per token, a session may be a request's subject, any of the owner's agent tokens writes into a session, titles never change. Five PRs (A1, A2, B1, B2, C), none L.
Consequence: the design, its open questions and the three PRs are `docs/plans/2026-11-30-styling-sessions.md`.

## 2026-11-30 — An agent's withdrawal is an app dismissal reason, not a state (#1358)

Why: an agent found 26 open needs of a superseded plan and could not clear them; the owner's only tool, Not for me, teaches "never again", the wrong signal.
Decision: `withdrawn` joins `DISMISS_REASONS` (never the owner's), with the token in `withdrawn_by_token_id` on garment and option_group (`drizzle/0078`, FK `ON DELETE SET NULL`, a check ties it to the reason). `decide` gains `withdraw-pick` and `withdraw-group`; the owner's Undo is its undo. Being dismissed, a withdrawal is out of every open list by construction; only the readers of the owner's word skip it (`notWithdrawn`: never-again, feedback). `update_need` (`updateOptionGroup`) corrects an open need instead of withdraw-and-recreate.
Consequence: a reader meaning "the owner turned it down" must call `notWithdrawn`. Rollback: the previous image shows a withdrawal as set aside, and its Undo there fails the check (a 500, nothing stored wrong); accepted, no client ships yet.

## 2026-11-30 — A session's rounds extend agent_round; 0079 and the A1 bridge (#1365)

Why: a session outlives its rounds (the agent reports on it again next week), and a report is what notifies, what Today says and where the feedback cursor moves; folding that into the session row would put a time series in one row. Linking by time alone fails because two open sessions overlap.
Decision: `agent_round` gains `session_id` and `questions`; a round is a session's, its window that session's previous round's end. Summary and questions live on the round only (the session reads its latest). The id is on needs, proposals and rounds, never on a pick (its need's). The session FKs have no ON DELETE action. `drizzle/0079` files each owner's rows into one "Earlier suggestions" session and aborts on a null or cross-owner row (a pick under another owner's need counts). `agent_round_owner_id_finished_at_index` stays until A2 moves the readers.
Consequence: the columns stay nullable until B1 (a rolled-back image writes none). Until A2 makes `sessionId` required, `create_option_group`, `suggest_garment` and `suggest_outfit` honour an optional one (judged in the write's statement under the lock), and without it `sessionTargetSql`, the bridge, files each new need, proposal and round (rounds stay per owner in A1) into the owner's newest open session, else a new Earlier one; A2 deletes the bridge.

## 2026-11-30 — Session ids required; the cap at first fill; abandoned empty sessions deleted (#1366, #1372-#1374)

Why: A2 removes the A1 bridge, so every agent write names its session. The cap counted only sessions that hold something, judged at start_session alone, so filling sessions started empty passed it (#1372); empty sessions were unbounded and unlisted (#1374).
Decision: the four writes require `sessionId` (zod's `SESSION_REQUIRED`). `namedSessionSql` judges, in the writer's statement after the lock's own, the session's state and the cap at its first row. A new pick always has a need (`PickProvenance`): lone suggestions stay legacy (decision 12.1), so a pick has no session to disagree with its need's (#1373). `insertSession` runs after its own lock statement and deletes the owner's open sessions still empty after `EMPTY_SESSION_TTL_MS` (30 min); the twin it answers is kept and its `created_at` restarts. This keeps decision 2 (empties neither counted nor shown) and lets nothing accumulate. Counting empties would charge an abandoned start a slot the agent cannot see. A quiet-close delete would race a first row across owners.
Consequence: an agent that holds an empty session for 30 minutes and then starts another gets "Session not found" for the first, and restarts it by title. `finish_round` refuses only another owner's session: one the owner left still takes the report, so its `feedbackUntil` is not lost. Rounds and the quiet close are per session; until PR C's card per session, Today's card sums every session whose latest round still waits and names the newest, so a later session never hides an earlier one's. `agent_round_owner_id_finished_at_index` stays for Today until PR C. PR C's `agent_request.session_id` must join the prune's no-reference check.

## 2026-11-30 — A session's Set aside: one writer over decideMany; Undo keeps what came round (#1367)

Why: Set aside takes every waiting item of a session (26 needs in production's Earlier session), so per-item writers would be 52 statements; and `session_set_aside` frees names and links (owner decision 6), so the agent may reuse them before the owner's Undo.
Decision: `transitionSession` (its own module: `decisions.ts` imports `sessions.ts`) reads and writes once each over `decideMany`'s and `reactToOutfits`' pieces (`subjectsReadSql`, `decisionWrites`, `reactionRowsSql`, `reactionWrites`, `writeAll`): an update per distinct change, never per item. A session-set-aside need comes back only with its session (`undo-set-aside-group`; `undo-group` refuses it). The session's Undo keeps set aside, as `kept`, a need whose name or open option's link came round since, rather than refusing the whole Undo. A proposal declined with its session is proposed afresh into the new session (`reproposeSetAside`). Returned reopens its need only while no other need holds the name (#1367's carry-over), else the need stays settled.
Consequence: `option_group.session_id` and `agent_round.session_id` are NOT NULL (`drizzle/0080`, null rows filed into Earlier first); a spec's raw need insert names a session (`test/integration/styling-session.ts`). Set aside writes no pick, so the garment check keeps `PICK_DISMISS_REASONS`.

## 2026-11-30 — A session's Undo restores its outfits exactly and may be refused (#1367 review)

Why: Set aside declined every waiting outfit with a null note and Undo reconsidered them to `proposed`, so a "Change this" note and a love with pieces to buy were lost; both moves stamped `reacted_at`, so the Undo read as an owner reaction; and Undo reopened with no check of the open-title index or the cap (a 500).
Decision: the outfit machine gains `set-aside` (proposed, revise, loved to declined, note kept) and `restore` (declined back to `outfit.set_aside_from`, a column set exactly while declined `session_set_aside`). Neither stamps `reacted_at`. Chosen over leaving revise and loved outfits out of Set aside (they would still wait in a set-aside session) and over a side table (a second writer to keep in step). `sessionTransition` takes a `ReopenBar` (`title-open`, `too-many`) read with the session behind the owner lock.
Consequence: Undo finds a session's outfits by the reason alone (only its Set aside writes it; a repropose or the owner's save clears it). `drizzle/0080` adds the column.

## 2026-11-30 — Only a session's Undo brings back what its Set aside took, unless that Undo kept it (#1367 review 2)

Why: the Outfits tab's Undo (`reconsider`) took a session-set-aside outfit alone, leaving a waiting outfit in a set-aside session; and a need the session's Undo kept set aside (a clash) had no way back at all.
Decision: the outfit machine refuses `reconsider` on a look with `set_aside_from`, as `undo-group` refuses a session-set-aside need, and the tab hides that Undo; a save of its garments takes it back by `restore` (`adoptProposal`). A kept need sits in an open session, so `undo-group` allows it then (`needUndoIsOwners`, `GroupState.sessionOpen`), through `undoSetAsideGroup`'s clash checks. Chosen over rewriting a kept need to an owner reason, which would teach "never again".
Consequence: `subjectsReadSql` and the inbox's needs read their session's state.

## 2026-11-30 — The inbox by session: a landing toast's Undo is an htmx post (#1368)

Why: Set aside and Done are native posts (PostForm, offline-guarded) landing on a page whose toast is an inert `SavedToast`, which had no button; the one Undo-in-a-toast pattern was `announce`'s, for htmx writes.
Decision: `SavedToast` takes `undo` (`data-undo-*`), and toast.js gives it `announce`'s Undo button: an htmx post to the session's `/undo` with the page as `returnTo`, answered `navigateTo` plus `announce`. Chosen over a PostForm cloned into the toast (outside the page's offline guard) and over a fixed banner (a second status region). The paging sentinel moved from the inbox to the session's page (`/wardrobe/wishlist/more` removed: the inbox shows at most 3 needs a session); a session's read now takes every need of it, `bought` too, as its history. A section's order is the later of its latest round and its newest write.
Consequence: a landing toast with an Undo needs its route to answer htmx itself (calendar's Remove does the same).

## 2026-11-30 — Today's card, the push and Outfits per styling session; a session as a request's subject (#1369)

Why: rounds are per session since A2, but Today summed them into one card and the push named no session, so two sessions' work still blurred, and the owner had no way to answer a session's questions in the app (decision 12.5).
Decision: `sessionRoundsSql` replaces `agentRoundSql`, the same scalar in Today's statement: a row per session whose latest round waits, `TODAY_SESSIONS` (3), then "N more"; the API's `TodayAgent` is `kind: 'sessions'` with `sessions` and `moreSessions` (no client yet, so no `round` alias). The push body is the session's title and counts, never its summary or questions; its tag is `agent-round-<session id>`, so one session's round never replaces another's unread one. Review, card and push alike, is `/outfits?session=` when the round brought outfits, else the session's page. `?session=` filters the read the tab already makes (lenient: an id with none of its outfits here shows all). `agent_request.session_id` (0081) has no `ON DELETE` action like every `session_id`, so the empty-session prune skips a session a request names; the request's page lists the sessions opened for it inside the no-agent line's statement.
Consequence: `agent_round_owner_id_finished_at_index` stays: `sessionRoundsSql` still reads an owner's rounds. A rollback to B2 leaves its prune unaware of the new key (0081's header).

## 2026-12-03 — withdraw_session: a fourth session state, and outfits go with their withdrawn pieces (#1383)

Why: asked to start fresh, the agent withdrew 26 needs one call at a time and left 22 proposed outfits orphaned in a session still open; only the owner's Set aside cleared them, and that is the owner's feedback signal, not housekeeping.
Decision: the session machine gains `withdrawn` and the agent's `withdraw` (from `open` only, waiting or not), written by `transitionSession` like the owner's moves: its open needs `withdraw-group`, its `proposed` outfits declined `withdrawn` (remembering `proposed` in `set_aside_from`); the owner's Undo restores exactly (`undo-withdrawn-group`). One pure rule, `withdrawalCascade`, takes a `proposed` outfit with any withdrawn piece and brings it back once none stays withdrawn, for `withdraw_suggestion` (decideMany) and `withdraw_session` alike. `needUndoIsOwners` now gates every no-signal dismissal on its session being open. Chosen over `set_aside` with an agent origin (it would read as the owner's verdict) and over an instant column on outfit (the pieces say when to restore).
Consequence: `drizzle/0082` widens three checks; a need withdrawn in a session since done can no longer be undone alone (Undo the session first).

## 2026-12-15 — A session is reviewed in one place: outfits, questions and a bulk move join it (#1390)

Why: the owner left 0 of ~42 agent items decided in 12 days; the audit (`docs/plans/2026-12-15-session-review.md`) found one proposal split across Wishlist and Outfits, the agent's reasoning read but not rendered, a round trip per need and questions with no answer path.
Decision: the session page is the review list and the need page its detail, leading to the next undecided need; a session's outfits are reviewed there (reversing 2026-11-30 decision 2) and the Outfits tab shows a line per session; the inbox is a list of sessions (reversing 6.1's two-to-a-row grid; desktop gets list beside detail); "Love and choose its pieces" is the first bulk move (2026-11-30 decision 1 deferred it); a question's answer is a session request naming its round and question (two `agent_request` columns); no sixth nav entry; robustness bounded to #1389, #978 and the open review findings. The owner delegated all six ("use your best judgement").
Consequence: the 22 stale proposed outfits of "Earlier suggestions" are deleted in R4 (owner, 2026-12-15); dark mode is audited later, colours staying in main.css's two theme blocks; every PR from R2 is checked in the installed app window at 390 and 1440 px.

## 2026-12-15 — onnxruntime-node moves to 1.31.1 to drop tar 7; cross-spawn to 7.1 (#1389)

Why: the vuln watch read 1 critical and 24 high advisories in the production lock: cross-spawn 7.0.6 (every parent's range is `^7`) and tar 7.5.22, fixed only in tar 8 and pulled by nothing but onnxruntime-node 1.21.0, whose install script `require`s it at load and calls it only for a CUDA download `.npmrc` skips. onnxruntime-node 1.22+ unpacks with adm-zip and depends on no tar.
Decision: bump onnxruntime-node to 1.31.1 (exact, per the 2026-11-14 entry's condition: the Dockerfile prunes `bin/napi-v6`, and the real-model job's steps prove the image cuts: run by hand on the publisher host (x86_64) at the PR's head, since `nightly.yml` cannot run while `DEVKIT_READ_TOKEN` is unset, #978: image build, `cutout:fetch-model` with its checksum, `scripts/smoke-image.sh` with the real model, `cutout-model.spec.ts`, evidence on #1402) rather than override tar to 8 under a package that declares `^7`; `.npmrc` takes the non-deprecated `onnxruntime-node-install=skip`. cross-spawn moves in the lock alone.
Consequence: no override is needed; the 2026-11-14 entry's pin rule stands at the new version, and the next bump is proven by the nightly once it runs again (#978), else by the same steps on the publisher's architecture.

## 2026-12-15 — The demo's agent writes as an mcp token minted inside the seed (#1392)

Why: every row an agent leaves (needs, options, proposed outfits, rounds, a request's claim) names a token, and the epic's screens must be judged on production's shape, so the demo persona seeds a session of 12 needs, 27 options and 15 outfits.
Decision: the persona's transaction mints an `mcp` token named by the bible's Account `Agent` row (`mintToken`, Agent access's own writer) and drops its secret; every agent row goes through the writers the MCP tools call, nested as savepoints. `--token`'s printed token stays separate: the seeded data never depends on a flag.
Consequence: the demo shows an agent connected; no one can present its token; agent rows carry the seed's `now()`, so the identical-twice proof compares them by name, not instant.

## 2026-12-15 — devkit holds the rules, not the enforcement: the merge path and metrics go

Why: devkit 7b66fbb (#576, #577) removed the metrics ratchet, scorecard, tier budgets and floors, and its merge, review, PR and gate scripts with the commit-msg trailer check; closet's targets and plan variables for them ran or set nothing.
Decision: drop `make ci-metrics`/`metrics-*`/`gate`/`pr`/`merge`/`review`, `docs/metrics/` and its merge driver, `GATE_MERGE_REQUIRES`/`GATE_CODEX_REVIEW` and `.githooks/commit-msg`; the tiers pass only `--floor <runner>` (the clock shift's reach check); `scripts/ci/metrics.conf` keeps only the vuln watch's line. A PR merges after one review round with a plain `gh pr merge --squash --delete-branch --match-head-commit`.
Consequence: the publisher's check_tree is the only proof of main; the test-time aims in AGENTS.md are advice. knip, dependency-cruiser, `knip.jsonc`, `.jscpd.json` and the statements report now have no reader (a lockfile follow-up).

## 2026-12-15 — The installed app: banners take room, a long-open app checks for updates, no `display_override` (#1398)

Why: the PWA audit (epic #1390, R7a) found the fixed status banners covering 100 to 170 px of the page, "Bought it" opening the offline page, decisions disabled offline with no reason, and an app left open never seeing a deploy (boosted taps never reload, so the browser never refetches `sw.js`).
Decision: the banner stack is measured into `--app-status-h` and every top offset reads `--page-top` (bar plus banners), not a sticky in-flow stack (the body is `h-screen`, so a sticky child would stop after one viewport); a link to a write's form page is `data-needs-network` with an `OfflineNote` beside it, like a form; `pwa.js` calls `registration.update()` on turning visible and every 30 min while visible and online, 5 min apart at least (`update-check.ts`), and a found worker waits for Reload as before. Manifest: `any` icons 96/192/512 and separate full-bleed `maskable` 192/512, shortcut icons from the dock's drawings; no `display_override` (window-controls-overlay needs a drag region and title-bar insets in the app bar first; minimal-ui and tabbed add nothing) and no `launch_handler` (focus-existing would make a shortcut do nothing without a launchQueue consumer).
Consequence: a custom `ICON_NAME` ships five siblings (README); the desktop window keeps the OS title bar over the app bar until a layout issue takes window-controls-overlay on.

## 2026-12-15 — A decision leads on inside decide's own read; the need page gets a `review` layout (#1393)

Why: the review queue's 303 needs the session's next waiting need after a decision, and statements are pinned (a decision is 6); `index`'s 15rem nav and 40rem body cannot hold a row of thumbs beside three options compared side by side.
Decision: `decide(..., { leadOn })` reads the subject group's session's needs (`subjectsReadSql`'s `queue`) in its one read under the owner lock and answers `next` (`nextWaitingNeed`: the need itself while it still waits, then later ones, then earlier, else the session page); only a page post without `returnTo` asks. A `review` layout (22rem list, the rest the detail, hidden below lg) joins `page-shell.tsx`. The session page drops its paging and its unlocks.
Consequence: no pin moved; the API twins answer as before; a still-looking need is skipped (nothing to choose) and a need set aside with its session counts as undecided.

## 2026-12-15 — Waiting means the owner can act; stale proposals go by a one-off command (#1395)

Why: `agentOutfitWaiting` looked at no piece, so outfits holding a set-aside or withdrawn piece counted as "to look at", blocked Done and kept Today's card; production's "Earlier suggestions" held 22 such outfits, their pieces withdrawn before #1387's cascade.
Decision: a pending outfit holding a piece gone (`offeredToStyle`'s rule) "needs a replacement", the agent's, out of every count; `agentOutfitPending` keeps the old set for a session's Set aside. Outfits are reviewed on their session's page; the Outfits tab keeps a line per session and `?session=` 302s there. Love and choose its pieces is one owner transaction over the reaction writer and `decideMany` (five statements). The 22 go by `maintenance:delete-stale-proposals` (dry run by default), not a migration: a migration cannot show the owner the rows first, and the rule is per owner and reusable on any install; the rule takes only outfits whose every piece to buy the agent withdrew (what the cascade would have taken), never one the owner set a piece of aside; a plain delete (`staleProposal` asks `outfitIsHeld`), the trigger writing each tombstone.
Consequence: `GET /api/v1/outfits?proposed=true` and `list_sessions`' `outfitsWaiting` leave those outfits out; a session's Done leaves them proposed on its page, the owner's Not for me their only way out (no agent tool writes into a past session), and the tab lists open sessions only.

## 2026-12-15 — One `?subject=` flag carries every decision toast's Undo (#1394)

Why: Not for me's toast had no Undo (`?decided=dismiss` named no pick), so the owner hunted for it in the collapsed set-aside list; only a session's moves carried one, through their own `?session=`.
Decision: every decision's 303 carries what it took as `?subject=<id>`, and the toast says what that id is (`UNDO_OF`: This one's need, the option, the need, the outfit, the session); the toasts that differed only in their subject got their own words ("Need set aside", "Outfit set aside"). The Undo posts the existing `/undo` routes through htmx, which every decision route now answers with `navigateTo` and `announce`. Not for me's reasons became one required radio choice with one Send.
Consequence: `?session=` is gone from the toasts (no client caches it); a new undoable decision adds a toast, an `UNDO_OF` row and an htmx answer on its `/undo`.

## 2026-12-15 — A missing ICON_NAME file stops the boot; maskable art sits in the safe circle (#1413, #1414)

Why: the manifest names `<stem>-96.png` and the `-maskable-` pair by ICON_NAME, so a custom icon shipped without them booted and 404'd in the install dialog and on the home screen; and the maskable copies' hanger reached 42% of the side from the centre, past the W3C safe circle (40%), so a round mask could clip the bar's ends.
Decision: `createApp` throws a `ConfigError` per file of `appIconFiles(ICON_NAME)` missing from `public/assets/`, naming it and the README row; no fallback (no other install is known; no back-compat before a client ships). `generate-icons.ts` draws the maskable art at 0.9 of the side on a full-bleed ground (farthest glyph pixel 38%, measured).
Consequence: an install with a custom icon must ship all six files or it does not boot; a new icon size goes in `app-icon.ts`, which the check and the manifest share.

## 2026-12-15 — A session's question is answered by a request naming it (#1396)

Why: a round's questions had no answer but a free-form request about the session, which nothing tied to a question, so the agent had to guess what a reply replied to.
Decision: `agent_request` gains `answers_round_id` and `answers_question` (1-based), both or neither beside `session_id` by a check, the round the request's session's by a composite key onto `agent_round (id, session_id)`, no ON DELETE action; the position within the round's questions is the insert's statement's. A second answer to one question is allowed (the page offers none while one stands). The feed carries the pair; `FEED_COVERAGE` does not move: every stored row answers nothing, which a cached row already says.
Consequence: an answer is an ask, so the outbox, `clientId` replay and every request surface take it unchanged; `list_agent_requests` names the question's text; the inbox cards lose their per-need Ask for the need page's one.

## 2026-12-15 — The inbox is a list of sessions; Today's agent block is rows; a page's offline word is the banner's (#1397)

Why: the inbox repeated each session's need cards two to a row (the owner's own wishlist ~2,260 px down a phone), Today's session card and requests card pushed the day below the first screen, and Today stacked its own offline line under the app's banner.
Decision: a card per open session (progress by `reviewList`'s rule in `inboxSessionsSql`, the latest summary, unanswered questions, Review; Done when nothing waits, since the inbox is the only place an open session is listed); the inbox counts no Unlocks; a jump link to Your wishlist; Today's sessions and requests are rows in one block, Review to the session page (the push too); `PageShell`'s `offlineNote` replaces the banner's generic line.
Consequence: Set aside a whole session is the session page's alone; Got it and the answer leave Today for the request's page; `PAIR_GRID`, `OPTION_ROW` and the inbox's need cards are gone; Today's first day row is at ~570 px with three of each.

## 2026-12-16 — Styling's strips choose at their start; the audit's page fixes (#1400)

Why: the R7 audit (epic #1390) found every Styling row opening centred on "No garment" (half a phone row empty, ~400 px of nothing before each desktop strip), and on Insights three lists ("Not worn lately", "Least worn", "Paid for, not worn yet") showing the same garments under three words.
Decision: `SnapStrip` takes `anchor="start"` (Styling's rows only, `regular` and `small`): items snap to a 1rem inset, a start spacer and an end one of the strip less an item, the observer's line 5% in. This narrows owner decision 2 of the desktop design ("the strips stay centred choices") to "the strips stay choices"; Recreate keeps centre. On Insights "Least worn" leaves the page (API and MCP keep it): owning 90 days or more, it is "Not worn lately"'s first five whenever five garments were never worn; "Paid for, never worn" stays, a different question (every priced garment never worn, any age, dearest first), with its note. Sizes in the filters group by the set of categories holding each, so a size stays one radio.
Consequence: Styling's Playwright checks read "at the start", not "centred"; a size used by several categories shows under their joint label, never twice.

## 2026-12-16 — A round that only asks questions is kept, and holds its session (#1424)

Why: `finishRound` stored a round only when it counted outfits or options, and questions live on that row, so questions asked before any suggestion or as a follow-up were dropped with `round: null`; the answer fields (#1396) need a stored round.
Decision: a round is stored when something still waits or it asks questions (`roundWaitsSql`, the insert's and Today's one rule); `sessionHolds` counts a round with questions, so the session is listed, has a page, an inbox card and escapes the prune; questions alone are kept only on an open session with room under the cap (a past session's or the cap's 409), carry the previous round's `since` on, and a retry with the same questions answers the stored round (`repeated`). "N questions for you" (inbox, Today, push) is `openQuestionsSql`: open until an answer stands. Questions never block Done.
Consequence: a follow-up of questions keeps its session's Today row counting the older round's items; the quiet close is unchanged (it asks nothing); `finish_round` answers `questions` and `repeated` beside `outfits` and `pieces`.

## 2026-12-16 — A sheet never changes the page's scroll (#1427)

Why: main went red at ce2865c: opening the Not for me sheet moved or narrowed every option card on the publisher's headless Linux Chromium (7.5 px at 1440, 13 px narrower at 390), failing session-review.spec.ts's "cards never move" checks; macOS's overlay scrollbars hid it. daisyUI's modal locks the root (`overflow: hidden`) and, where CSS `if()` does not run, sets its `scrollbar-gutter: stable`, so a gutter appears or a bar vanishes as a sheet opens. A gutter kept always (tried first) took 15 px from every narrow layout there instead.
Decision: views/assets/main.css overrides the lock, unlayered: `html { overflow: visible; scrollbar-gutter: auto }`. A sheet changes nothing about the page's scroll in any browser.
Consequence: the page behind an open sheet can scroll by wheel or touch on the backdrop (it stays inert to taps: sheets are modal dialogs; a sheet's own content does not chain). Layout specs comparing boxes across a sheet are proven only on Linux (the publisher).

## 2026-12-16 — An option leads with its decision; a split subject can be compact (#1399)

Why: at 390 px an agent's option showed photo, chips and Ask on the first screen and its price and This one on the second; the requests list read every state in one muted grey with no answer; Bought a different one named its need under nine fields; a card strip's ‹ sat over "Size to buy".
Decision: `SuggestionSection` moves into the garment page's summary above the chips at every width, and `PageShell` `split` gains `subjectBelowLg: 'compact'` (main.css caps the subject's `data-subject-media` at 30svh below lg), a layout piece, no page `lg:`. Requests: a look per state, an answer's first line, an Ask on the list and its empty state. The form's title names the need, its banner first. A card size's step buttons sit high over the photo (`CARD_STEPS`).
Consequence: a page whose body leads with a decision opts into `compact`; a new strip card must lead with media at least 8rem tall, or its steps land on text.

## 2026-12-16 — An OAuth reconnect keeps the feedback cursor (#1425)

Why: a reconnect (idle grant, connector removed and re-added) minted a grant with `feedback_read_at` null, so `get_suggestion_feedback` re-told every past decision; "a rotated token hears everything" was meant for hand-made static tokens, and a reconnect is the same agent going on.
Decision: `mintToken` gives the new grant the greatest `feedback_read_at` of the grants it replaces (same OAuth client, same user, revoked in the same transaction), in its insert. A new client, or a reconnect after the grant was revoked already (by hand, or a code replay), starts at null; a static token still starts at null.
Consequence: the agent's first feedback read after a reconnect tells only what is new; claims and `styling_session.token_id` still name the old row (attribution shows its name).

## 2026-12-16 — On GitHub Actions make runs without devkit; the read-token steps go

Why: devkit is private and no `DEVKIT_READ_TOKEN` exists, so every nightly (and any manual ci.yml run) died at its "Materialize devkit" step. devkit's owner decision 2026-12-16 (its decisions, "On GitHub Actions make runs without devkit") chose a skip over a read token: its seven-line stanza sets `DEVKIT := 0` when the bootstrap cannot reach devkit on Actions.
Decision: the stanza replaces the four-line one and the six token steps are deleted. Below it `ifeq ($(DEVKIT),1)` holds `SHELL`, the devkit guards, eslint (its config imports devkit/lint), the server's tsc (tsconfig includes vitest.config.mts, which imports it), secrets-check, ci-db and ci-e2e/screenshots (throwaway_pg.sh is devkit's); the else is a `devkit_skip` ::notice:: line. With DEVKIT=0, ci-guards still runs actionlint, plain-js and lg-check, and ci-typecheck the views' projects (`typecheck:views`, split out of `typecheck`). smoke-image.sh skips devkit's contract probe only on Actions; the nightly's cutout-model.spec step is a notice.
Consequence: off Actions nothing changes. On Actions ci.yml's test and e2e jobs and the nightly's cutout-model.spec are notices, not checks (the image's real cutout, the page audit, Lighthouse and WebKit still run); they return when Actions can read devkit.

## 2026-12-16 — ci.yml keeps only its static job

Why: since devkit #592 make runs without private devkit on Actions (DEVKIT=0, entry above), so ci.yml's `test` and `e2e` jobs only printed a skip notice: two runners spent on no-ops.
Decision: owner decision 2026-12-16: delete both jobs; `static` (`make ci-deps ci-quick`) stays. The ci-db, ci-e2e and screenshots targets and their DEVKIT=0 skips stay: the publisher's check_tree runs them.
Consequence: the tests, the browser run and the 390 px screenshots run only on the publisher host or by hand; no Actions artifact carries the screenshots. They return to Actions only if Actions can read devkit.

## 2026-12-16 — removeUnheldOutfits lives with outfitIsHeld, breaking the queries cycle

Why: devkit #594's layer-check fails on any import cycle, and closet had one: calendar/queries → week-plan/queries (`removeUnheldOutfits`) → outfits/queries → calendar/queries (`insertEntry`).
Decision: `removeUnheldOutfits` moves to `src/web/outfits/references.ts`, beside `outfitIsHeld`, whose doc already named it as its consumer. It deletes outfits by the outfit-holding rule, so the outfits area owns it; calendar, replace, plan and week-plan/queries import it from there. The edge `calendar → week-plan` is gone, not hidden: no re-export, no lazy import. `.devkit-rev` moves to 6741957 so layer-check enforces it.
Consequence: `import_cycles=0`. A new caller that deletes outfits nothing holds imports `outfits/references`, never a feature's queries.

## 2026-12-16 — The specs' stand-in internet is 127.0.0.1, admitted by address and port

Why: the stand-ins (link-sites, the weather, JMAP and OAuth client stubs, outbound-fetch.spec) listened on a second loopback address, which Linux routes but macOS needs `sudo ifconfig lo0 alias` for on every boot, or about 22 specs failed with EADDRNOTAVAIL (#1401).
Decision: `DestinationPolicy.allowsAddress(address, port)` takes the checked port (production's `PUBLIC_DESTINATIONS` ignores it). Every stand-in listens on 127.0.0.1 through `standInInternet()` (`test/support/stand-in-internet.ts`), whose policy admits 127.0.0.1 on its servers' ports alone; a private probe is 127.0.0.1 on another port, still `blocked-address`. The rebinding specs' second DNS answer is an RFC 1918 address, refused, since 127.0.0.1 on the shop's own port is admitted; `intranet.test` resolves there too.
Consequence: no sudo step on any machine and no alias check in the gate plan. A spec must not name 127.0.0.1 as "private" on a stand-in's port: there it is reachable.

## 2026-12-16 — Merging a duplicate garment: online only, a replay for it is a 404

**Why:** #1439 adds `mergeGarments(keep, drop)`, which deletes the duplicate. The outbox (#178) may still hold a wear or wash queued for it on a phone that was offline, and a wear may be waiting on the owner lock when the merge commits.
**Decision:** a merge is owner-initiated and online only (a `PostForm`, disabled offline, never queued). A replay for the duplicate answers the clean 404 of a deleted garment, as after a delete: nothing is resurrected and nothing is re-pointed at the kept garment. `setWoreToday`, whose owner lock is folded into its statement, read the garment in the snapshot from before its wait, so a garment deleted meanwhile now surfaces as `garment_wear_garment_id_foreign`'s violation, answered `not-found` (`isForeignKeyViolation`; it was a 500 after a concurrent delete too). The kept garment takes the duplicate's public link when it has none, so a link already given out keeps working; the sharing module writes it (`handOverPublicShare`, beside `setPublicShare`, in the merge's transaction), so the link keeps one owner.
**Consequence:** `src/web/wardrobe/merge.md` holds the rules; a new table naming a garment joins `repoint` there.

## 2026-12-16 — An agent sets a garment's photo from a link, fields first

Why: #1440: update_garment had no photo or product link, so agents buried links in notes and re-created garments to fix a photo.
Decision: update_garment takes `sourceUrl` (the form's own reader validates it) and `photoUrl`. The fields save first (a refused one fetches nothing, spends no budget), then the link-import budget, then `replaceGarmentPhotoFromLink`: `fetchLinkPhoto` stores a pending photo, `replacePhotoWithPending` (writes.ts) claims it and swaps it in one transaction, cutout queued; any failure discards it. add_garment_from_link and suggest_garment take both as `LinkOverrides`; suggest_garment judges "suggested before" by the `sourceUrl` kept.
Consequence: a refused photo link answers an error with the fields kept (the tool is idempotent: call again). A photo-link refusal reads `<reason>: The photo link: …`. The API has no photo-by-link route yet; create_garment (#1441) and bulk suggest (#1442) reuse these two steps.

## 2026-12-17 — A garment's prices split into listed and paid, each with a currency (0084, expand step)

Why: #1441: `garment.price` meant a listing on a wishlist row and what was paid on an owned one ("Bought it" overwrote it), in dollars only, so cost per wear could read a listing and a euro price was dropped or misread; agents put retailer, rating, style code and sale prices in notes.
Decision: (plan check on #1451) 0084 adds `listed_price`, `regular_price`, `currency`, `price_paid`, `paid_currency`, `price_checked_at` and the details columns, and copies `price` by status (wishlist to listed, owned to paid, `USD`) under every owner's lock; nothing reads or writes `price` after it, and #1453 drops it (contract step). Cost per wear and insights read `price_paid` alone, and only in `HOUSEHOLD_CURRENCY` (never the listing, never converted); budget fit reads the listing, unknown in another currency. A regular price below the listed one is the writers' refusal, not a check, so #1443's refresh can move the listing (and clears `regular_price` once listed reaches it). `price_checked_at` is stamped by `storedFields`, never posted. The prices stay `private`; the details (retailer, style code, colour name, size fit, rating, reviews) are not.
Consequence: one input shape, `GarmentDetailsInput` (`src/web/mcp/tools/garment-details.ts`), feeds create_garment, update_garment, suggest_garment and add_garment_from_link, so a new detail is added once. A merge (#1439) fills the kept garment's blanks by group (`FILLED_GROUPS`, `src/wardrobe/merge.ts`): the listing with its currency and check time, the price paid with its currency, the rating with its review count, each taken whole only when the kept garment's is wholly empty. Rolling back past 0084: `docs/operations.md`.

## 2026-12-17 — A garment may settle several needs

**Why:** a merge (#1439) of two garments that each settled a need by "Bought a different one" leaves both `option_group.resolved_garment_id` on the kept garment; the feedback's `boughtNeedId` and `subjectsReadSql`'s `resolvedBy` were scalar subqueries over it and failed every later read ("more than one row returned by a subquery").
**Decision:** the state is legitimate and the merge does not refuse it. Going from a garment to its need is `needSettledBySql` (`src/web/wishlist/queries.ts`): the first decided need, then the lowest id. Each need's own decision still names the garment in `needs`; the purchase names the first need.
**Consequence:** no reader may assume `resolved_garment_id` is unique (there is no unique index); a scoped feedback read lists such a purchase under its first need's session only.

## 2026-12-17 — Capsules hold pieces to buy; the agent creates a capsule by name (0085)

Why: #1454: the agent plans a capsule as owned pieces plus pieces to buy, and a wishlist item and the garment it becomes are one row, so membership survives "Bought it" with no code; but `changeMembership` paired owned garments only, and no tool could create a capsule.
Decision: (plan check on #1457) an add pairs an owned garment or a wishlist item `offeredToStyle()`; MANAGE may add them; every closet read keeps `inCloset`, and only `readCapsuleView` shows them (`toBuy`, `toSpend` per currency, never summed; no price for VIEW). A decision turning a piece down (a pick dismissed, withdrawn or chose_another; the picks of a need dismissed, set aside with its session or withdrawn) deletes its memberships in its own `writeAll` statement (`leftCapsulesWrite`); Undo does not restore them (owner call). The add's insert judges `offeredToStyle()` itself, in the statement after the owner lock (the lock statement's snapshot predates its wait, so an add queued behind a dismissal paired the piece, and the dismissal's Undo showed it again); the to-buy read filters only `onWishlist()`, no writer leaving an orphan. `set_capsule_membership`'s `capsuleName` (trimmed, inner spaces kept) reuses a name in any case or creates the capsule, stamped `capsule.added_by_token_id`, in one owner transaction; creating stays the owner's.
Consequence: 0085's `ON DELETE SET NULL` writes a synced row without the owner-lock mark, safe only because tokens are revoked (`revoked_at`), never deleted: the cascade runs only in an account's deletion, which the sync triggers let pass. A writer that deletes token rows must revisit it. "Build an outfit" from a capsule's pieces to buy is #1458.

## 2026-12-17 — A round of suggestions in one call: suggest_garment's `options`

Why: #1442: a round of 15 options was 15 calls, and the link-import budget (10 a minute) cut it mid-way, leaving the agent to work out what had landed.
Decision: (owner, on #1442) the budget stays; `suggest_garment` takes `options`, up to `OPTIONS_PER_CALL` (one window of `MCP_LINK_IMPORT_LIMIT`), rather than a second tool (owner rule 2026-12-16: stretch a tool before adding one). Not a zod union: a top-level `anyOf` is no object schema and clients refuse it, so the one object's fields are optional and a refinement asks for one product or `options`. Each option runs the one-product path in its own transaction, answered by index (`created`, `existing`, `refused`, `rate_limited`); an option already an open pick of its need is `existing` before any fetch (`openPickOrRoom`, reading `SuggestedProduct.groupId`), so the retry after `retryAfterSeconds` completes the round. The one-product form still refuses a product suggested before.
Consequence: `ToolContext.allowLinkImport` answers the window's remaining seconds (`LinkImportTurn`), and `spendLinkImport`'s 429 carries them.

## 2026-12-17 — The MCP instructions: a task-to-tool map, Closet the source of truth

Why: #1449: the owner's agent asked for features Closet already had (a decision queue, tracked feedback, collages, gap reasons) and kept its own copy of the profile, because `INSTRUCTIONS` described only the round step by step.
Decision: the instructions (`src/web/mcp/instructions.ts`) add a task-to-tool map, the source-of-truth rule (read the profile, sizes and fields from Closet every conversation, ask when empty, keep no copy, details in fields) and the feedback rule (a reason changes the next round, one example), paid for by cutting what the tool descriptions already say: 5266 bytes before, 4957 after. Every sentence must change what the agent does: the text loads on every connect.
Consequence: `instructions.spec.ts` fails on any snake_case word in them that is not a registered tool or a listed value, so a renamed tool fails the unit tier until the text follows.

## 2026-12-17 — A sale is a regular price above the listed one, drawn in one place

Why: #1452 shows #1441's regular ("was") price; #1441 lets it equal the listed price (no check), so #1443's refresh can move the listing up without a message.
Decision: `isOnSale` (`src/wardrobe/money.ts`, in cents) is the one test: above is a sale, equal or none is not. `ListedPrice` (`src/web/wardrobe/listed-price.tsx`) is the one rendering of a listing, its regular price in `<s>` with a hidden "was"; the garment page and `PriceAgainstBudget` (every option card) use it. Rating and review count are not private (#680 names only prices and notes): a VIEW grantee sees them on the need page, never a price. No "price as of" label until the owner decides #1443.
Consequence: a new place that shows a listed price renders `ListedPrice`, never `priceLabel` alone, or a sale reads as full price there; the one exception is an agent outfit's to-buy badge and line (`agent-cards.tsx`), a word on a tile with no room for two prices.

## 2026-12-17 — get_styling_context: one composed read with what is missing

Why: #1450: a round began with about 8 reads, and an agent facing empty fields kept its own copy of the profile, which drifted from Closet's.
Decision: one read tool (the only new one, #1449's rule) composing the tools' own reads and answer builders, refactored only to expose them; the capsules' to-buy pieces come from `capsuleToBuySql` correlated per capsule (`capsuleOverviewSql`), not a get_capsule per capsule. The feedback is read with its `until`, never acknowledged. `missing` names empty fields with a question each. `ownerId` reaches only the closet and capsules, as the composed tools scope it. No deltas, no photos.
Consequence: 10 statements (13 is its tools' sum less their token reads); the demo persona's answer stays under 64,000 bytes (`mcp-styling-context.spec.ts`), and a tool whose answer changes changes the context's with it.

## 2026-12-17 — garment.price dropped (0086, contract step of 0084)

Why: #1453: 0084 (#1441) copied `garment.price` into `listed_price` and `price_paid` and nothing has read or written it since; production ran 973e928 (0084 included) before this shipped.
Decision: 0086 drops the column and `garment_price_check`; the export's omitted `price`, the guard's `price` and the "never writes garment.price" spec go with it.
Consequence: rolling back past 0086 (or 0084) is the pre-migration dump; `docs/operations.md`'s 0084 down steps are gone, so the 2026-12-17 entry's rollback pointer now means the dump.

## 2026-12-17 — Housekeeping proposals: not synced, and their items cascade past a merge

Why: #1384 PR A: the agent proposes archiving garments and the owner confirms or dismisses on the phone; the plan (owner-approved) settled the storage.
Decision: `housekeeping_proposal` and its items (0087) are **not synced**: no trigger, feed resource or outbox kind, confirm and dismiss online only (`data-needs-network`). Their writers still run in `ownerTransaction`, which serializes the pending cap and a confirm with the owner's own archive or delete. An item's `garment_id` and `into_garment_id` cascade on delete: **the one exception to merge.md's repoint rule**, since a proposal about a garment merged away has nothing left to ask; a confirm's `outcome` keeps the counts. Both actions (`archive`, `merge`) are in the check now so PR C needs no migration for them; `merge` answers "not available yet" until then. A garment the owner kept (its proposal dismissed, or unticked on a confirm) may not be proposed again for 30 days; a pending one past 14 days reads `expired` by the clock.
Consequence: the confirm's archive is `archiveGarmentsIn` inside the proposal's transaction and logs select mode's one `garments.archived` line; PR C's merge decisions may widen `housekeeping_proposal_item_decision_check` (a migration of its own).

## 2026-12-17 — Merge proposals: confirmed pair by pair, a merged pair kept in the outcome

Why: #1384 PR C1: the owner reviews each proposed merge on #1448's own confirm step (what moves, whose photo), but a merged pair's item cascades away with the duplicate (the 0087 exception), so it cannot hold its own decision.
Decision: the merge runs as `mergeGarments` with a gate (`MergeGate`, called in its transaction once both garments are locked and judged) that locks the proposal, appends the pair to `outcome.merged` before the delete cascades its item, or writes the rule's refusal (`refused_*`) as the item's decision; the last pair decided confirms the proposal. 0088 lets a merge's `outcome` exist while pending and on a dismissal, and adds `bought` with its item columns for C2. A double submit is `changed: false` (the pair is in the outcome).
Consequence: the feedback's items are the live items (`coalesce(decision, status)`) plus `outcome.merged` read `done`; an archive confirm (`/confirm`) on a merge is a 409.

## 2026-12-17 — Bought proposals: one item, confirmed on "Bought it"'s own form

Why: #1384 PR C2: an agent told "I bought it" could only add a closet garment, a duplicate of the wishlist row; the owner should confirm the purchase with its real day and price.
Decision: `action: bought` takes one `purchase` (one wishlist item: one form confirms one purchase), read at propose by "Bought it"'s `readPurchase`, so the prefilled form never carries back a value it refuses. The owner's Review opens `GET /wardrobe/:id/bought?proposal=`; its post (`POST /wardrobe/:id/bought?proposal=`, the wishlist's route) calls `transitionProposal`'s `buy`, which runs "Bought it"'s writes (`purchaseIn`, split out of `buyWishlistItem`) inside the proposal's lock. An item bought meanwhile is its own decision, `not_on_wishlist` (0089), not `not_in_closet`, which says archived.
Consequence: `buyWishlistItem` is `purchaseIn` + `logGarmentBought` in its own owner transaction; a second purchase caller composes those, never a copy. The wishlist owns the form's route, so a bad day or price re-renders it with messages and the owner's values (no feature draws another's page); the page write is a two-op Twin.

## 2026-12-17 — goes_with_closet: a candidate judged in memory, and violations the page does not show

Why: #1475: the agent saved a product to learn whether it fit the closet, then withdrew it; it also had no word on the owner's rules, budget or season.
Decision: `checkGoesWithCloset` (`gallery/ideas.ts`) judges a wishlist item or a candidate (the garment form's reader over `GarmentDetailsInput`, a garment of id 0) through the page's own search (`judged`), in one statement. Violations: never-rules and avoided pairs against the partners a rule-free search finds (`ruleViolations`; always-rules are kept or moot, never broken); a USD price over `BUDGET_CEILINGS` (the labels' bounds, now code); a warmth no forecast day suits for the default occasion (`warmthMiss`/`daysMiss`: assessOutfit's bounds, the rest of the outfit at its most forgiving).
Consequence: the wishlist page and the API keep `goesWithCloset` without violations (the page says "not the weather"); a band's bounds change in `BUDGET_CEILINGS`, the labels and get_style_profile's description together.

## 2026-12-17 — Catalogue audit: `missing` and `likelyDuplicates` in search_garments, `stale` in list_suggestions

Why: #1478: the agent kept its own list of what was incomplete or catalogued twice (owner: extend tools, no new ones).
Decision: `missing` is `GridFilters.missing` (gridWhere, so the API's GET /garments takes it too; the grid page has no control yet). `likelyDuplicates` narrows candidates in SQL (`GridFilters.lookalikes`) and groups them with `lookalikeGroups` over the form's `nearDuplicates` + `sameBrand`: no second rule, groups unpaged, answered as `{ groups }`. A group links pairs, so an unbranded garment can join two named brands; each merge is still a pair. Stale options live in list_suggestions (search_garments never reads the wishlist), from `readInbox`'s rows: `ageDays` is computed by Postgres against `suggested_at`, which Postgres stamped, so a shifted JS clock never ages them.
Consequence: `GridFilters.lookalikes` is never a grid count (it ignores the brand); a grid control for duplicates would need the judge.

## 2026-12-18 — get_closet_coverage: over-represented groups and uncovered situations

Why: #1477: coverage said what was missing against the agent's targets, not what the closet has too much of, nor which situations of the owner's weeks it cannot dress.
Decision: "Can anything dress this" is the generator's page of one (`dressSituations`, `limit: 1`): a fit stops the draws at once, a miss spends them once and its near miss's problems say what is lacking; no second scorer and no full pages. Situations are the template's occasions on each forecast day, grouped by `weatherBand` (the needs fields the matching reads), so 16 days cost a handful of draws runs. The pool is Goes-with's whole closet (coverage is what is owned, not what is clean), saved outfits not skipped. Over-represented: a target's copies past 2 × its quantity, else more than 2 garments of one `nearDuplicates` kind; one rule per group, the target's first.
Consequence: a new field `assessOutfit` or the generator reads of `WeatherNeeds` joins `weatherBand`, or days it tells apart share a band. The thresholds are `OVER_TARGET_FACTOR` and `LOOKALIKE_GROUP_MAX`, named in the tool's description.

## 2026-12-18 — suggest_outfit dryRun: the writer's judgements over an unlocked read, the Ideas tab's scorer

Why: #1476: the agent learned only from the owner's reaction that an outfit broke a rule or fit no weather (owner: extend tools, no new ones).
Decision: `dryRun` stays on the write tool (a read-only token never sees it). `proposeOutfit`'s judgement of an outfit already there is now `metProposal` + `declinedAgain`, and `slotRefusals`/`goneOf` judge rows already read, so `previewProposal` runs the same functions over `proposalPreviewColumns` (no owner lock, no FOR UPDATE: `cascadeRowsSql`'s `lock: false`). The score is `judgeOutfit` (`generator.ts`: the per-idea `judge` + `ideaOf`, chosen garments flagged by never-rules as locks are), pinned equal to each generated idea in `generator.spec.ts`. The session needs to be open, never to have room.
Consequence: a dry run can disagree with the write that follows when a write lands between them; the write judges again under the lock. A new proposal check goes in a judgement both paths call, never in `proposeOutfit` alone.

## 2026-12-18 — SSO: an OIDC relying party of the household's identity provider (#1483)

Why: standardization `sso-design.md` (owner-adopted 2026-12-18): one identity provider for the fleet, federated login with local sessions; closet is rules 1–3, 7 and 8 (rule 5's consent is #1484).
Decision: `src/web/sso/` on `openid-client` (code + PKCE S256, nonce, state, `client_secret_basic`, scope `openid`); a signed, callback-path transaction cookie; `user_identity` unique on (issuer, subject) and (user_id, issuer); an unknown identity is refused, never provisioned, and registration stays as it is (rule-7 debt, like the password form); linking by `user:sso` or by the signed-in account at `/auth/sso/link` behind its password and a fresh provider sign-in (`auth_time` ≥ start − 5 s); `make break-glass`; inert with `SSO_ISSUER` unset.
Consequence: password login and registration stay beside SSO until the rollout's step 5 removes them in one revertable PR. Closet cannot sign anyone in through SSO while the provider's host is down (accepted); live sessions and break-glass keep working.

## 2026-12-18 — Sessions end 30 days after they began, and an expired session is not an ended one

Why: SSO rule 3 caps a web session at 30 days, absolute; closet's JWT lived 365. With sessions ending monthly, rule 8 asks that expiry keep the device's caches and outbox and sign in again as the same person, where until now expiry was handled as a revocation (`Clear-Site-Data`, the worker's caches dropped).
Decision: every session (SSO or password) ends 30 days after its `iat`; tokens issued before are capped by their `iat`, so the deploy signs out every session older than 30 days. The cookie outlives the token by 30 days. An expired token whose account, fingerprint, restore epoch and session version still hold clears nothing (`expiredSession`); the gate sends an SSO-opened one to `/auth/sso/start?returnTo=` and any other to the login page, which says "Signed out". Ended and expired is still ended.
Consequence: the first deploy signs out long-lived sessions once (password sign-in works as before). The worker keeps handling `/auth/login` (no-store, and how it learns a session ended); only `/auth/sso/*` and `/auth/break-glass*` bypass it, a narrower reading of rule 8's "never handles /auth/\*", since Profile and its settings live under `/auth/`.

## 2026-12-18 — An SSO step-up sends prompt=login with max_age=1, never max_age=0

Why: finplat's live step-up never called back. Authelia 4.39.28 `internal/oidc/util.go` `RequestFormRequiresLogin`, with `max_age` present, returns `age == 0 || authenticated.IsZero() || requested.IsZero() || authenticated.Add(age*time.Second).Before(requested)`: `max_age=0` demands a login even right after the re-auth on its consent page ("Failed to confirm your identity"), so closet's `/auth/sso/link` would loop the same way.
Decision: `src/web/sso/idp.ts` `STEP_UP_PARAMS` is `prompt=login` + `max_age=1`. `prompt=login` forces the re-auth; `max_age=1` passes straight after it and still obliges the provider to send `auth_time`. The callback's `auth_time` check (start less 5 s) is unchanged and stays the guarantee. Never set it back to 0.
Consequence: same change as finplat#1084, locus#211, orbit#208, kitchen#164. #1486 (MCP consent by SSO) goes through the same `stepUp`, so it inherits this on rebase; its own docs and tests still say `max_age=0`.

## 2026-12-22 — A shopping round without ceremony: names, a default session and cursor, an in-call wait (#1490)

Why: a one-off ask ("find me a rain jacket") cost 12 to 16 MCP calls, most of them `start_session`, `create_option_group`, carried ids and a copied `feedbackUntil`, and a rate-limited import came back for the agent to retry.
Decision: `suggest_garment` takes `needName` / `sessionTitle` as optional alternatives to the ids (a one-of check, never a union), resolved through `startSession` and `needNamed` (`createOptionGroup`; an open need of that name is reused and answered as `needReused` with the budget and note it kept, so words the call gave and the need did not take show). Every write taking `sessionId` defaults it to the one open session the calling token started (`soleOpenSession`; never another agent's), named back as `defaultedSession`, a 400 naming them otherwise; `styling_session.token_id` is the one owner of "this token's sessions", so an OAuth reconnect moves the replaced grants' open sessions to the new token in the mint's transaction (`carryOpenSessions` in `personal-tokens.ts`, beside #1425's cursor carry) rather than the default matching a replaced chain (the column's only other reader is the agent's label, which a same-client reconnect keeps; a closed session keeps its token); `withdraw_session` keeps it required, since a guessed withdrawal is the one write a default could make wrong. `finish_round` defaults `feedbackUntil` to the `until` this token's last unscoped read served, held in process memory (`ToolContext.feedbackServed`, a map in `routes.ts`), not a column: no migration. `/mcp` waits a spent link-import window out once, outside any transaction: one waiter per user, only when ≤ 30 s remain (proxy read timeouts), abandoned with nothing fetched or written when the client disconnects (`CallAbandoned`).
Consequence: the rain-jacket round is 7 calls (`mcp-garment-links.spec.ts`); specs inject `linkImportWait`. The served map assumes one instance, keyed by token id: a restart, a reconnect (a new id), or a finish on another instance, finds none and moves no cursor, so the feedback is told again (the safe direction). Not safe: two conversations on one token share it, the later read's `until` wins, so a conversation that finishes on the default after another read since skips the decisions told only to that other one; they are lost to the agent if that one never acts on them. A copied `until` avoids it; accepted because one conversation per token is the norm. The default also ends a read whose answer was lost on the way.

## 2026-12-22 — plan_trip_outfit creates trips; the clientId is derived from the trip, not the token (#1493)

**Why:** "plan my Lisbon trip" stopped at "create the trip in the app first". A retried call must not make two trips.
**Decision:** `newTrip { name, startsOn, endsOn, place? }` goes through `readTripForm` and `addTrip`, its `clientId` a uuid hashed from name and days (never the place: spellings of it are one trip). `trip.client_id` is unique per owner, so any of the owner's tokens retrying is the same trip. `place` is only the destination text (unlocated): an agent holds no search coordinates and the tool has no destination budget.
**Consequence:** the same trip made again after the owner deleted it is a 409 telling the agent so (`addTrip`'s 410, createTripOnce's design); a different name or date makes a new one. The outfit's day and a saved outfit are checked before the trip is made, so a refusal leaves no orphan. Extras go through `addTripItem` per label, the unique label index keeping each once.

## 2026-12-22 — Style constraints: columns on the profile, one pure check that warns

Why: #1385 part 1: the agent had no word on materials the owner avoids, how they run against the weather, or what a category may cost beside the band.
Decision: three nullable `style_profile` columns (0091): `avoided_materials` (a set, never `other`), `warmth_tendency` (`runs-hot`/`runs-cold`), `category_budgets` jsonb `{category: '80.00'}` in the household currency, each checked so `{}`, `[]`, a bad price or a ceiling of 0 cannot be stored; not a child table (a second synced child for ≤ 7 numbers always read whole). `constraintConflicts` (`src/wardrobe/style.ts`) is the one check, answered as `conflicts` by goes_with_closet (its band check moved out of `violations`), suggest_garment, create_garment's suggestion and suggest_outfit's dry run (pieces to buy only); never a refusal. Warmth tendency is returned only: the warmth checks already take the personal °C offset, the same lean.
Consequence: a constraint is added to the column, `StyleConstraints` and the form's `constraints=1` marker, which keeps a page cached before #1385 from clearing them; `PUT /api/v1/style-profile` requires the three (null for none), so a client that predates them is a 400, never a silent clear. `other` and the owner's own categories have only the band; another currency is never judged. Part 2 (the agent proposes changes) is #1492.

## 2026-12-22 — Profile proposals: typed lines, deltas for sets, the pages' writers at confirm

Why: #1492: the agent learns standing preferences in conversation and had no way to keep them; owner rule: no new tool, changes the owner did not see go through a proposal (#1384).
Decision: `propose_housekeeping` action `profile`, stored as `housekeeping_proposal_line` (0092, not synced): one tickable line per change, typed columns held by checks to what the profile's and `brand_size`'s columns take, keyed per field (a set's value, a category, a brand's `brandKey`). Sets are add/remove deltas, so a line merges with whatever the owner saved since; confirm reads the live profile under the owner lock and saves it with only the changed fields (untouched / set / cleared). A no-op line is dropped at propose and named back; a confirmed line that became so is `already_set`. Only an unticked or dismissed line blocks its key for 30 days. A brand deleted meanwhile is added back (the page showed "Now: none"). Each field is one entry per table typed by `ProfileLineField` (`LINE_FIELDS`, pure: key, no-op, merge; the web's labels, stored columns, readers and the tool's changes), never a `switch`: a new field fails tsc until every table has it. Nothing ticked is judged after the proposal's state (a merge or bought is its 409 whatever is posted).
Consequence: the line's unique key is an expression index (`coalesce(subject, '')`): drizzle-kit's introspection drops `NULLS NOT DISTINCT`, so the drift check never settled on one. Rollback: the previous image's proposal page 500s on a `profile` row (`TITLE[row.action]`), its Today row text is undefined, and its `GET /api/v1/housekeeping-proposals` 500s (the response serializer refuses the unknown `action`); bounded by the 14-day expiry, and its MCP cannot create one. Dismiss such rows by hand if rolled back.

## 2026-12-23 — An outfit edit takes who made it; the agent's rename is not a person's choice (#1498)

Why: `updateOutfit` made every edit `person` (#659) and claimed the planner's entries, so an agent renaming its open proposal would have kept it off the review card, and renaming a planner one-off would have put it on Saved.
Decision: `OutfitEdit` carries `madeBy` (required, as `OutfitInput`'s). A person's edit is unchanged; an agent's writes only name/notes in the same statement: origin, `planned_by` and reaction untouched.
Consequence: a new `editOutfit` caller says who it is (`BY_PERSON` on pages and the API, `originOf(ctx)` over MCP).

## 2026-12-23 — suggest_outfit ifFits; outfit_ideas; tool descriptions at most 1 KB (#1491)

Why: checking an outfit then proposing it took two calls; `suggest_outfit` and `suggest_outfits` differed by one letter and agents mixed them up; descriptions (51.9 KB in all, the longest 3.5 KB) load on every call.
Decision: `ifFits: true` runs `dryRunProposal`'s checks and writes through the same `proposeOutfitTo` only when they pass (`wouldPropose` and no `breaks-rule`; the weather's problems only for a `date` given, formality's only for an `occasion` given, since the defaults, today and all-day, are a guess; `conflicts` warn, never stop it); `dryRun` and `ifFits` are exclusive. `suggest_outfits` is `outfit_ideas`, no alias (no client ships). Every description is at most 1024 characters (`mcp.spec.ts`); the detail lives in `src/web/mcp/tools.md`, "What a description leaves out".
Consequence: a new tool detail goes in tools.md first and in the description (or INSTRUCTIONS) only if an agent needs it to choose or call the tool or to expect a refusal: agents never read tools.md; the write still refuses what changed since its check.

## 2026-12-23 — WebKit nightly (#978): two Safari bugs fixed in the app, the rest absorbed by the specs

Why: the first nightly to run WebKit (devkit token set) failed 15 specs; each group reproduced on a Mac's WebKit, the two app bugs in Linux WebKit too, each in a page of a few lines with `public/bundle.css`.
Decision: `openSheet` gives the first focus itself (`autofocus`, else the first Tab stop): WebKit's first `showModal()` focused nothing under daisyUI's closed `.modal` (`display: grid`, `visibility: hidden`). `CollageRow`'s pieces are `size-10`: WebKit sized a hanger span (height and `aspect-square`) to 8 px in the fit-content strip. Specs absorb the rest: `pressTab` (Option-Tab), `gotoWhenIdle`, touch hides strip steps, the dismissed install dialog takes no tap, the worker blocked where the spec routes the page. Skips: sw-update's offline half and Styling's held newer page (existing limits; the latter passes in WebKit with the worker blocked), and wears' timeout toast under a new one, `WEBKIT_HELD_REQUEST_NEVER_TIMES_OUT` (an XHR timeout fires against a silent server, never under a held route).
Consequence: a Mac and an iPhone differ from the Linux nightly in focus (a tapped button takes none; Tab skips buttons), so focus code is proven in a Mac's WebKit (`docs/testing-webkit.md`).
Sheet focus rule: on every open `openSheet` focuses the `autofocus` control, else the first tab stop, as Chromium's `showModal` already does. On an iPhone this raises the keyboard on purpose for the text-first sheets (Styling's Save outfit name, the Ask your agent textarea) and the date picker for the outfit page's Plan. Focusing the dialog container was rejected: a keyboard user would have to Tab first.

## 2026-12-23 — Restore drill: closet alone from the cluster dump, no off-NAS copy for 0.1 (#655)

**Why:** the only database backup is the deployment's nightly `pg_dumpall`, and replaying it rolls back every household app; nothing had proved a dump and a photo copy restore together.
**Decision:** the owner's option (b): the existing dumps, no off-NAS copy before 0.1 (a dead NAS volume loses both halves). `docs/operations.md#backup-and-restore` restores closet's block alone; the drill ran once against scratch copies (`docs/reports/2026-12-23-restore-drill.md`).
**Consequence:** the deletion guard counts a restore's orphaned sets, so a dump more than about a week older than the photos is refused by the nightly; `--force` then deletes superseded variants and orphaned rows outright, so the runbook checks those counts in a dry run first.

## 2026-12-23 — The agent undoes a plan, logs a repair, locates a trip, on the app's writers and budgets (#1501)

Why: three edits the owner made in the app and the agent could not; owner rule 2026-12-16: extend tools, add none.
Decision: `plan_week` `undo` is `undoWeekPlanFor`; `update_garment` `repair` is `garmentToMend` + `readRepairForm` + `logRepair` (owner only, as the page and API: the issue's "MANAGE as any edit" would have widened an owner-only record); `plan_trip_outfit` finds a place through `placeAnswer` and writes through `addTrip`/`newTripPlace` or `locateTrip`. The search and the destination are counted on `weatherLimits` through `ToolContext.weatherBudget`, never a checker of `/mcp`'s own (that would double the user's Open-Meteo budget). `newTripPlace` now takes its door's `charge`, so no request type reaches `trip-actions.ts`.
Consequence: a place is picked only when one result is left after the qualifier (every comma part in its label), or one labelled exactly as given (a candidate passed back); else unlocated with the candidates. An agent's searches count against the owner's weather-page budget (the trade for one Open-Meteo budget); a newTrip retry searches nothing. `update_garment` stays `idempotent`: `logRepair`'s `once` answers the same entry (day, kind, note, cost) already logged; the entry is its own key, since a client id column would need a migration.

## 2026-12-24 — The nightly audit's new a11y kinds fixed at their component, spacing on touch only (#1401)

Why: nightly run 51375099255 failed the compare on 8 new kinds: Today's agent-block h3 under the h1 (heading-order), the colour picker's 13 px search on 4 forms, three overlapping link areas on the wishlist inbox.
Decision: the agent block's part headings are h2 (beside the day rows'); `.ms-search-input` is `pointer-coarse:text-base` in `main.css` (its two-class rule outranks the `input:not(...)` guard). The inbox: the need's session link `pointer-coarse:mt-7`, the sessions heading row `pointer-coarse:mb-3`, a session card's title link `block` (it wrapped beside the badge into two fragments a centre tap fell between).
Consequence: a fine pointer's layout is unchanged except that a wrapped session title's whole box is its link; a phone's ready card is 28 px taller, the sessions heading 12 px. The measure is untouched.

## 2026-12-24 — The nightly's own config follows the app's decisions, not the reverse (#1401, #978)

**Why:** the first nightly past devkit (run 51375099255) failed three jobs, none of them the app: the model mount was the runner's uid, the page audit still expected the `/.well-known/*` catch-all's old `{}` 200, and desktop WebKit on the runner ran add-from-photo's walk past 30 s; Lighthouse, never reached, failed `bf-cache` on the sign-in page.
**Decision:** the workflow chowns `models/` to 1000:1000 as `docs/operations.md#permissions` tells a deployer; step #174 expects the JSON 404 (PD-0011); the walk gets 60 s; `bf-cache` warns, since the sign-in page is `no-store` on purpose (#661).
**Consequence:** a nightly failure that contradicts a recorded decision is fixed in the check; the image, the routes and the sign-in headers are unchanged.

## 2026-12-24 — WebKit projects get a 60 s test timeout (#1401)

Why: the nightly's Linux WebKit runs long walks 1.3 to 2x slower than Chromium (offline-writes 23 to 31 s, add-from-photo 25 to 34 s, styling 29 s); per-spec `setTimeout`s kept being added one failure at a time.
Decision: `playwright.config.ts` sets `timeout: 60_000` on `webkit` and `Mobile Safari`; Chromium keeps 30 s. add-from-photo's own 60 s (WebKit-only) is removed.
Consequence: a slow WebKit walk needs no per-spec timeout; session-review's explicit ones stay (they set 60 to 120 s for their own longer walks).

## 2026-12-24 — User stories live in docs/stories.md, each held to its proving test by docs-check (#1513)

**Why:** no doc said what the app promises each person, and `docs/conventions.md` keeps stories out of area docs; a renamed test silently dropped whatever it proved.
**Decision:** `docs/stories.md` holds one table per actor (`| Story | Area | Spec | Test |`); Test is a literal piece of a test's own title, or both cells say `none`. `scripts/ci/docs_rules.sh` fails a row whose spec is missing, whose title no `it(`/`test(` carries, whose area is not an index name, and a count line that does not match the rows; it prints proven and none counts.
**Consequence:** renaming a proving test means editing its row in the same change; a new feature adds its stories there. The `Tests` area has none (no user-visible behaviour).

## 2026-12-25 — The re-plan deferral spec pins its clock to a day's last minute (#1515)

**Why:** a gate run started at 23:58:59 failed owner-lock.spec.ts's deferral case once: it read `t.today()` after the re-plan's 5 s lock wait, which crossed midnight, while the re-plan logged the day of the `new Date()` it was given. The 365d shift was incidental (whole days; no hour or DST moves). `replanOnce` derives its day and claim from that one instant and nothing reads Postgres's clock, so production is unaffected.
**Decision:** the spec fakes `Date` at 23:59 of the household's day, asserts the deferral names that day, then moves to the next minute and checks the new day's run judges the entry. No `clock_shift.conf` entry.
**Consequence:** the midnight crossing is exercised every run instead of once a year; the rule is in `test/reference.md` (a spec that waits on a lock reads today once).

## 2026-12-25 — Styling's bar state is an attribute, not a :has() over the swapped preview (#1517)

**Why:** after Shuffle redrew `#styling-preview` out of band, Playwright's WebKit (1 run in 10 on a Mac) never re-matched the bar's `group-has-[[data-preview-garment]:not(...)]/bar:` classes: Shuffle stayed filled beside an enabled Save. A `:has()` whose subject is inserted by a swap under an anchor that stays is what WebKit misses; one whose anchor arrives with it, or that reads a state change (`:checked`), re-matches.
**Decision:** the bar wrapper (`data-styling-bar`) carries `data-chosen`, drawn from the rows (`chosenAny`) and toggled by styling.js's `syncChosen` with Save's `disabled`, on every choice and on the preview's `htmx:oobAfterSwap`; the classes are `group-data-chosen/bar:`. Rule in `views/assets/AGENTS.md`.
**Consequence:** of the app's `:has()` sites only the two bar classes read swapped content under a kept anchor; main.css's `:root:has(.dock)`, `:has(.app-bar-tabs)`, `:has(.page-shell > .action-bar)`, `:has(.form-actions)` and `body:has(.dock)` read what a boosted body swap brings under a kept `<html>` and are left as they are (no failure seen; an attribute there would lag a frame behind the swap), flagged on the PR.

## 2026-12-26 — No page names the release; a script error names its static build (#1521)

**Why:** with `SENTRY_DSN` set, `data-release` on the error script changed every signed-in page's ETag on every deploy, so the daily warm downloaded the whole wardrobe again after a server-only one (scale persona: 802 pages, 7.4 MB). The ETag spec booted one release without a DSN and could not see it.
**Decision:** `errors.js` sends `assetVersion` (`<html data-asset-version>`), tagged `page_asset_version`: it says which client code threw. The event's release stays the server's. A page cached before this still sends `release`, tagged `page_release`. `page-etag.spec.ts` boots two releases of one static set (`AppOptions.staticId`) with a DSN and expects the same tags.
**Consequence:** a script error names the static build, not the commit; several server-only releases can share one. Nothing release-specific goes in a page body but /about's. A changed static file still changes every tag (#1522).

## 2026-12-26 — The author finds the bugs; only risky PRs get a reviewer

**Why:** owner, 2026-12-26: a default review round on every PR repeated work the author is best placed to do.
**Decision:** the author tries to break the change before opening the PR and lists case, result and evidence in its body. Low-risk PRs merge on that plus green local checks; risky or unsure ones get one fresh reviewer agent before the PR opens. No repeat rounds. AGENTS.md Workflow holds the short form, `docs/workflow.md` step 3 the full one.
**Consequence:** replaces the one-review-round rule of 2026-12-15. No new check or script; a bug that gets past it is fixed forward with a test.

## 2026-12-26 — suggest_garment's options overlap their fetches, and store no photo until their turn (#1524)

**Why:** ten options took the sum of twenty shop waits, long enough for a proxy to cut the call. #1524 proposed importing (fetch and pending photo) five at a time, but five pending photos beside six of the user's own pass `MAX_PENDING_PER_USER` and evict theirs.
**Decision:** `importLink` is split into `fetchLink` (memory only) and `keepLinkPhoto`. Options are placed, spent for and saved strictly in index order (`OrderedSaves`); only `fetchLink` overlaps, `OPTIONS_FETCHED_AT_ONCE` at a time, so a call holds one pending photo at most, as before. An option whose answer hangs on one still in flight (the same product, or the need's last place) waits for it, since a refused fetch gives the place back.
**Consequence:** the answers are the serial ones, text included; a call that ends early drops fetched photos with nothing to discard, but the up to four options begun after a 5xx keep their new needs (empty, reused by the retry) and their spent imports. One shop now sees up to five of a call's options at once; one that limits simultaneous requests answers `blocked-by-site` where a serial call passed (no real shop measured). A shop that hangs holds the saves behind it for its 10 s. Up to five fetched photos (15 MB each at most) wait in memory.

## 2026-12-26 — A page that differs only in its static build is a 304 for the worker, checked by hash (#1522)

**Why:** every page names the static id, so one changed CSS rule made the installed app download its whole offline copy again: scale persona, 813 refetches, 7,979 KB of bodies, and 230 KB for the new worker's install.
**Decision:** pages carry `X-Page-Content`, the ETag's digest with the build left out. The worker's refetch sends its copy's (`X-Copy-Content`, `X-Copy-Build`), gets a 304 with the new headers, writes the new build into the body and stores it only if it hashes to the 304's strict ETag; anything else is fetched whole. `If-None-Match` stays strict, since a browser without the worker would keep a body naming the old scripts. The install copies files of the same path and revision from an installed older precache, if their bytes hash to the revision, now a SHA-256 (Web Crypto has no MD5).
**Consequence:** the same refresh sends 28 KB of bodies (ten tile fragments, which carry no tag) plus the headers, about 0.73 MB; the install fetches 30 KB. The deploy that ships this still downloads every page and static file once: every revision changes, and older copies have no content tag. The server still renders every page. A build id written into a page in any other form than `?v=` or `data-asset-version` makes that page download whole again.

## 2026-12-26 — The cutout model loads when a photo is staged, not when its cutout is queued

**Why:** the first cutout after 15 idle minutes took 7.1 s on the production host against 3.6 s warm; the difference is the model's load, spent after the save while the person watched.
**Decision:** staging a garment's photo (the add sheet's upload, a link import's form with a photo) calls `CutoutQueue.preload()`, so the load runs behind the form. The upload is the trigger, not the sheet's opening: it needs no client change and a photo is certain to exist.
**Rejected, measured on an M4 with the real model:** a graph optimised ahead of time saves about 0.7 s of load the preload already hides, for 956 MB of disk tied to one CPU; onnxruntime's memory arena showed no gain beyond the noise.
**Consequence:** an abandoned form holds the model's memory for 15 minutes. A photo replaced on the garment page still loads the model cold: its upload queues the cutout at once.

## 2026-12-28 — "Looking for" is a mark on a wishlist item, not a status (#1535, slice 1)

**Why:** a piece wanted but not found yet ("a wool coat") had no home: every wishlist item read as a product, so styling, the owner's and the agent's, was anchored on things with a link.
**Decision:** `garment.looking_for_at` (since when) and `looking_for_budget` (household currency, `private`: never to a VIEW grantee). It stays a wishlist item, so every closet read and every plan already leaves it out. The checks tie the budget to the mark and refuse the mark on an agent's suggestion; none ties it to `status = 'wishlist'`, since after a rollback the older image's "Bought it" would fail on it: `lookingForWrite` and "Bought it" keep that rule. It is cleared by unticking it or by "Bought it", never by adding a link or by a form without the `looking=1` marker. The agent may record one (`create_garment`, attributed by its token) and is told not to shop for it unasked.
**Consequence:** the page ignores the mark on a closet garment; the API and MCP answer a 400. The public share page still says "To buy". Attaching an agent's options to one, and swapping it in outfits once bought, are slice 2.

## 2026-12-28 — An option bought for a piece looked for takes its place; one only chosen does not (#1535, slice 2)

**Why:** the agent's options for "a wool coat" had no tie to the piece saved outfits hold, so buying one left every outfit to mend by hand.
**Decision:** `option_group.looking_for_garment_id` names the piece (one standing need each). The purchase's own transaction settles the need, moves the piece's outfit slots and capsules to the garment bought and dismisses the piece `found`, on every path that buys; an outfit holding both drops the piece's slot. The swap is on buying (owner): a choice may still change. A found piece is not bought again (409), so an option and the piece bought at once have one winner; buying the piece itself keeps its outfits. Returned looks for the piece again and moves nothing back; so does the owner's Look for it again, for a wrong garment picked or one deleted. Deleted or unticked, the piece swaps nothing.
**Budget:** a need for a piece stores none; the piece's (private) is its only one, read live, and the agent is refused another. A stored one showed to a VIEW grantee once the piece was deleted and the link with it. Other needs' budgets show as before.
**Undo:** the owner's Undo of a need is refused while another of its name or piece stands (it was a 500 from the unique index).
**Consequence:** the mark counts only on the wishlist (`isLookedFor`), so a garment an older image bought reads as an ordinary one. Rolled back by the steps in `docs/operations.md`, an older image buys an option without the swap.

## 2026-12-31 — An open need takes options even when its session is past

**Why:** Returned, or an Undo, reopens a need but not its styling session. The owner saw it as still looking while every way for the agent to add an option was refused, each refusal pointing at another.
**Decision:** a pick belongs to its need, and an open need is the owner still asking: `judgePickSession` allows it in the need's own session whatever that session's state, and `suggest_garment` by name or `lookingForId` answers that need. The session is not reopened (its title or the open-session cap could bar that), and takes no new need, proposal or questions alone; no need in it is linked to a piece.

## 2026-12-31 — Restoring a garment marked Returned undoes Returned

**Why:** Returned is a decision that also archives; Restore only changed the status. Undoing a mistaken Returned left an owned garment badged "Returned", refused a real return later (409), and kept its need open, so the agent went on shopping for it.
**Decision:** Restore (page and API) sends the decision machine `kept` when, and only when, the garment is dismissed `returned`, in the restore's own owner transaction. It clears the dismissal and, while the garment's need is open, settles it as a purchase does: other open options set aside, a piece looked for found again and its outfit slots and capsules moved. A need answered, set aside or withdrawn meanwhile is left alone.
**Consequence:** no migration: a garment restored before this is mended by Archive, then Restore. "A different one" lost its link when its need reopened, so restoring it leaves that need open for the owner to close. When another need took the name before the return, the return left the need settled but looked for its piece again; Restore leaves that piece wanted, since the owner may have looked for it again on purpose. Every Restore now takes the owner lock in a statement of its own.

## 2026-12-31 — A styling session may name the capsule it builds (#1386, step 1)

**Why:** an agent planning a capsule had nowhere to say so, and the owner could not go from the capsule to the choices waiting on them.
**Decision:** `styling_session.capsule_id` (nullable, set null with the capsule): one capsule per session, many sessions per capsule. A later start of an open session links one that has none and never replaces one. The link is recorded and shown only; what a bought option does to the capsule is a later step.
**Consequence:** whoever reads the session or the capsule reads the link (both are part of the shared wardrobe). The session's emptiness rule applies: a capsule lists no empty session.

## 2026-12-31 — A one-off outfit counts as a repeat only while it is recent

**Why:** every day dressed leaves a one-off outfit, and the generator never offered a saved combination again, so a closet of 8 tops, 4 bottoms and 3 shoes was planned for 12 weeks and then never again.
**Decision:** kept outfits and one-offs still coming are always barred. A one-off last worn or planned within 28 days is barred only while something else is left. An older one is free. A one-off that lost a garment is not reused: it is history, and a new pick makes a new outfit.
**Consequence:** no migration and no generator version bump. The week planner now often reuses an outfit; Undo leaves a reused one in place.

## 2026-12-31 — A purchase joins the capsule its styling session builds (#1386, step 2)

**Why:** a session could name a capsule, but the owner added each purchase to it by hand.
**Decision:** `decideMany` adds the garment bought to the capsule of the need's session, in the purchase's own statement: any option, a sibling bought after the need was settled, or a different one. Buying joins, choosing does not. A session done or set aside still links its capsule, so a reopened need's purchase joins it. Returned leaves the membership (archived garments are hidden from capsule reads), and neither Restore nor any Undo adds one back.
**Consequence:** the API's purchase answer names the capsule (`capsuleJoined`) and the `garment.bought` line carries its id. Coverage, outfits and session counts from the capsule are not part of this step.

## 2026-12-31 — Change removes the one-off it replaces, and a public link keeps a one-off

**Why:** changing a day from idea A to B to C left A and B under "Worn and planned", neither worn nor planned. #748 gave Remove the marker for this; Change still pruned only the planner's (the 2026-11-13 origin entry's "stay" list). Both paths would also have deleted a one-off with a public share link, breaking the link.
**Decision:** `replaceEntryOutfit` calls `removeUnheldOutfits` when the old entry had `outfit_created`, or the planner rule holds (entries from before 0060). `prunableOneOff` (`src/web/outfits/references.ts`) is the one predicate for what may be pruned: origin `idea`/`planner` and no `shareable_id`. The prune and Remove's confirmation both ask it, so Undo and the re-plan keep a shared one too.
**Consequence:** Change asks nothing and has no Undo; saving, editing or sharing an outfit is what keeps it. The op line's `plannerOutfitsRemoved` is now `oneOffsRemoved`.

## 2026-12-31 — A coverage run's log ends by naming what failed

**Why:** a gate's `ci-db` failed and its log tail was only the coverage table (#1539). Vitest skips that table when a test or suite fails (failed suites count as failed tests), so what ends in it is an error no test owns, such as an unhandled rejection, and its report sits above the table.
**Decision:** `scripts/failure-summary-reporter.ts`, listed beside `configDefaults.reporters` and silent without coverage, prints one line per unhandled error, failed suite and failed test (20 at most) after the table, or at the run's end when there is none. `coverage.reportOnFailure` stays off.
**Consequence:** a red coverage run says why at its end. An error outside the test run (a globalSetup teardown) is not in the list.

## 2026-12-31 — The service worker tells a session that ran out from one that ended

**Why:** the 2026-12-18 entry keeps an expired device's caches and notifications, but the worker took any 401 to its own fetch for the session's end: on the first open after day 30 it dropped the offline copies and the push subscription, and the reminders stopped until turned on again in Profile.
**Decision:** the gate's 401 of an expired session says `X-Session-Expired`; the worker then stops and drops nothing, and a tab root's revalidation sends the page to the 401's `HX-Redirect`. Any other 401 is still an end, so an older server or a cookie past its grace behaves as before. Only the 401 carries the header, never a page or a file: those are cached, and a copy repeating it after the sign-in would stop every warm. So the worker's own refetch of a public page over an expired session is a 401 too. With the caches kept, an SSO sign-in as another account (no form post, so no SESSION_ENDING) lands on a tab root with a query, which the worker never opens from its copy (`pastStaleCopy`).
**Consequence:** supersedes "an expired cookie plus a deploy loses the offline copies" (2026-11-13, #656). A password sign-in still drops the page caches on the login page; only the subscription and the queued writes outlast it. A new fetch of the worker's own reads its answer through `sessionVerdict`.

## 2026-12-31 — A capsule being built is judged, and counted, on its own pieces

**Why:** a session could build a capsule, but coverage still read the whole closet, so it missed what the capsule lacks, and the owner could not see how far it had come (#1386).
**Decision:** `get_closet_coverage` takes `capsuleId`: targets, over-representation and situations read the capsule's closet garments; rain gear stays the whole closet's, as Ideas with a capsule has it (an umbrella is not chosen per capsule). A target not owned names the capsule's pieces to buy that match, never counted as owned. The session's capsule carries `owned`, `toBuy` and `openNeeds`, derived in its read and kept out of the changes feed.
**Consequence:** the counts move without the session's revision. A synced resource must not carry them.

## 2026-12-31 — Dates of the same length move the trip's outfits with it

**Why:** a trip postponed or entered a week off lost its day-by-day plan: every day outside the new dates was treated as left out.
**Decision:** as many days as before from another first day means the whole trip moved (`tripMovedBy`): each dated `trip_outfit.day` shifts by the same amount, the rows kept. A changed length behaves as before.
**Consequence:** the outfit-and-day index is checked row by row, so the shift is two updates (out past both date ranges, then back), two statements only a move pays. Worn calendar entries stay where they are.

## 2026-12-31 — On a trip, Today and the reminders offer the trip's outfits

**Why:** on the days someone lives out of a suitcase, Today and the morning reminder offered clothes left at home and never the outfit packed for that day.
**Decision:** they read the trip's outfits of the day beside the calendar, in the statements they already send, and write nothing until "Wore it". get_today and GET /api/v1/today carry them as `tripOutfits`, not as a new row `kind`, which clients read as a closed list.
**Consequence:** one that dresses the day replaces the home ideas; an evening one alone keeps them. The weather line is still home's.

## 2026-12-31 — A trip outfit is marked worn for its own day, also afterwards

**Why:** "Wore it" worked only on the day itself, so a forgotten tap lost the wear: the clothes from the suitcase counted as clean and unworn.
**Decision:** `tripWearDay` replaces `wearableToday`: a dated outfit marks its own day once it has come, after the trip too; one without a day marks today while the trip is on. A page left open past midnight therefore marks yesterday, never today. Worn state stays per day (#573): the entry's day must be the copy's. The API keeps `wornTodayEntryId` and adds `wornEntryId`.
**Consequence:** `POST .../wears` may answer a day before today. A past day's wears carry no instant, as the calendar's past-day mark. An outfit without a day cannot be marked once the trip is over: nothing says which day it was.

## 2026-12-31 — A forecast six hours old is refreshed before it is shown

**Why:** any kept forecast was served at once and refreshed behind the page (#114), so a trip opened a week later, or Today in the morning, showed and dressed for an old one; nothing else refreshes a trip's destination.
**Decision:** past 6 hours (`MAX_STALE_MS`) an ordinary ask waits for the refresh, at most 2.5 s (`STALE_WAIT_MS`), then serves the kept one. Between 1 and 6 hours it is served at once, as before. The normals never wait: they change once a year.
**Consequence:** Today is rendered whole, so with the provider hanging, the loads made while a try is running (one try per 10 minutes, the retry pause) take up to 2.5 s longer; the limit stays small for that reason. The installed app gives a page 3 s before its cached copy answers, so on a slow network such a load can show the cached Today.

## 2026-12-31 — An order email waits for a shop page that is only briefly unavailable

**Why:** a 503 in the minute of the poll settled the email as having no products, so the purchase never reached the review list.
**Decision:** a timeout, network or DNS failure, 5xx or 429 leaves the email `failed` for up to `ORDER_MAIL_ATTEMPTS` reads; the last settles it with what was found, never parks it. Each read lists what it found at once, so a page that answers once and fails later is not lost.
**Consequence:** the job counts as `failure` until the email is settled, as for any failing email, so a shop outage shows there (at most three polls); it sends nothing to the error tracker.

## 2026-12-31 — A worn day is read from its wears

**Why:** editing an outfit rewrote what the calendar showed for every day it had been worn, against the wear log.
**Decision:** `entriesSql` reads a worn entry's garments from its `garment_wear` rows and an unworn one's from the outfit's slots, in the same statement. A worn row opens the outfit, not Styling. Trip outfit cards stay the outfit as it is: they are the packing plan.
**Consequence:** Undo then "Wore it" is how a worn day is corrected; it snapshots the outfit as it is then. The row's name stays the outfit's current one.

## 2026-12-31 — The agent revises its outfit in place, and one sent back is its turn

**Why:** after "Change this" the agent could only propose a second outfit; the first stayed waiting on the owner, who had to turn down (and so forbid) a design they never rejected.
**Decision:** `suggest_outfit` takes `outfitId` and rewrites that proposal, moved by the reaction machine's `repropose` with the owner's note kept. `revise` leaves `agentOutfitWaiting`: its own heading on the session page, out of every "to look at" count and of Done's gate.
**Consequence:** `GET /api/v1/outfits?proposed=true` no longer lists one sent back. A saved outfit stays beyond the agent except its name and notes. A revision with new garments ends a public link the owner gave the proposal.

## 2026-12-31 — Editing one of the agent's outfits makes it yours

**Why:** a save of a new outfit with a proposal's garments adopted it, but editing the proposal and saving did not: it stayed "From your agent", off the Saved tab and the pickers, and a day on the Save sheet was refused.
**Decision:** `updateOutfit` adopts (`adoptProposal`) when a person's write of the rows leaves a pending proposal complete, before the plan, under the same owner lock. "Pending" is a column of `lockForEdit`'s statement, so an ordinary edit costs no more. A Styling Save posts every row, so saving with the garments unchanged adopts too, as composing the same set anew would. Name or notes alone, an outfit still holding a piece to buy, and the agent's own edits change no reaction.
**Consequence:** `SaveResult` carries `adoptedProposal` (the `outfit.updated` line too); Styling's Save without a `returnTo` lands on the outfit with the "Saved the suggested outfit" toast.

## 2027-01-01 — Saved outfits come back once nothing new is left

**Why:** the generator never offered a kept outfit, so every save or love took a combination out of Today and "Plan my week" for good: a closet of 16 combinations with all 16 saved got an empty week. #1543 had fixed this for one-offs only.
**Decision:** kept outfits are a fallback, in steps, each only when the one before has no idea: new combinations, then kept ones not on the calendar or a trip within 28 days, then anything worn lately. Outfits still coming and the agent's untaken ones stay barred. An idea that is a kept outfit takes its accessories, so the pick reuses that outfit instead of saving a copy. `generateIdeas` and `GENERATOR_VERSION` are unchanged.
**Consequence:** `nothing-new` means everything is planned, untaken or ruled out. A closet with new combinations gets the ideas it got before.

## 2027-01-01 — A planned outfit changes for one day, or everywhere

**Why:** a tap on a planned outfit opened it in Styling, whose only Save edited it in place: swapping Thursday's shoes changed the saved outfit on every other day and trip, and nothing made a variant of an outfit.
**Decision:** one flag, `asNew`, on Styling's Save: leave `outfit` and save the rows as a new outfit is saved. An unworn calendar row's link carries the entry (`replace`), so the flag there is "Only for <day>" (`replaceEntryOutfit`, no new write) and without it "Change the outfit everywhere". A name left as the edited outfit's is dropped.
**Consequence:** "Only for <day>" makes a kept outfit, as any Styling save does. `replace` beside `outfit` is no longer a 400; a trip still is.

## 2027-01-01 — A trip day's weather and ideas are the trip's

**Why:** Today showed a packed day's outfits, but its weather line, the morning reminder and the ideas were home's: weather the traveller was not in, and clothes that were not in the suitcase.
**Decision:** `todayFor` reads the day's trip (the first located one) with its entries. The weather is the destination's, none while unlocated, the phone's fresh location excepted; ideas draw from the packing list (the closet while it is empty) and no row shows when it makes nothing new. The page's Refresh marks itself `away=1`, so a day at home pays no read; the API gives no `nextCursor` rather than carry the trip in GET /ideas' cursor.
**Consequence:** "today" is still home's date: a destination a day ahead may have no forecast for it, and then no weather line (its ideas use the typical day). "More ideas" on a trip day opens the trip's gallery, which draws from the whole closet.

## 2027-01-01 — A garment's edit form saves only what the person changed

**Why:** the form posts every field and its save wrote them all, so a name changed on the phone cleared the brand, materials and notes an agent (or a MANAGE grantee, or "Bought it" on another phone) had written since the form was opened, and nobody was told.
**Decision:** the form carries the values it was opened with, rendered by the server as its own post in JSON, and the save writes the difference (`form-edit.ts`). Not a version check that refuses a stale form: the two writers mostly touch different fields, and a refusal costs the person what they typed. Fields judged against each other are guarded in the one UPDATE's WHERE; only when that fails is the row read under the owner lock and the edit laid over it. The same field changed by both is the form's, and so is a listing whose currency changed meanwhile, whole: an amount is never filed under a currency it was not typed in.
**Consequence:** an ordinary save is still 2 statements, the conflict 7. A form cached before this, or one whose opened values cannot be read, writes every field it posts, as before; the markers (`props`, `product`, …) stay for it. A field changed elsewhere meanwhile is kept without a word to the person, who sees it on the garment page the save opens.

## 2027-01-01 — `user:add` creates an account without opening registration

**Why:** adding a household member took `REGISTRATION=open` and two redeploys, and meanwhile anyone who reached the site could register.
**Decision:** `npm run user:add -- <email>` inserts the account from the host, with the registration rules. This replaces "there is no CLI" in 2026-11-25 (#670). It reads no `REGISTRATION` mode and does not touch the running gate: whoever runs it already holds the host. No invite link creates an account, and an unknown SSO identity is still refused. The `open` window stays as the alternative.
**Consequence:** under `first-user`, an account made this way is the first one. The operator knows the first password until the person changes it in Profile.

## 2027-01-01 — An agent's unscoped reads bound their history

**Why:** `get_styling_context`, the read every round starts with, carried every suggestion ever turned down and, before a first `finish_round`, all feedback: about 2 KB a weekly round, past what an MCP client takes as one answer within months.
**Decision:** what is standing is answered whole. Without `sessionId`, `list_suggestions` holds the newest 15 of each history list and a `get_suggestion_feedback` with no cursor the newest 30 of each list, both counting the rest in `older`. A session's read is whole, and a read from a cursor is never cut, so no new decision is lost. No summary or taste model is stored: "never again" is already the writers' refusals.
**Consequence:** older history is read a session at a time. A lone pre-session suggestion that falls past the newest is no longer listed, and is still refused by its link.

## 2027-01-01 — The agent takes back what an agent planned, and nothing else

**Why:** four tools write plans and none removed one, so "no, I meant Friday" left the outfit on both days until the owner deleted it by hand.
**Decision:** `unplan_outfit` removes an entry with `planned_by` `agent`, unworn and without a selfie, or a trip outfit with an agent's token, whichever agent's. It is narrow because "nothing deletes" protects what the owner made: their choice, a wear, a photo, and the planner's entries, which have their own undo. The guard is a flag on the app's own deletes (`agentsOnly`), judged on the row being deleted, so an entry the owner marks worn or takes over meanwhile is kept.
**Consequence:** a worn entry stays out of the agent's reach even once unmarked, since both make it the person's. `destructiveHint` stays false: what goes, an agent wrote and can write again. The packed ticks that go with a trip outfit are the one trace of the owner's, as when they remove it themselves.

## 2027-01-01 — The app's database sessions run with Postgres JIT off

The statement that reads the outfit ideas' inputs (Today, Refresh, Styling's Shuffle, `outfit_ideas`) has an estimated cost of about 192,000 in the scale persona's closet, past Postgres's default `jit_above_cost` (100,000), so it was compiled on every execution: `EXPLAIN ANALYZE` put 47 ms of a 58 ms execution in JIT. The estimate grows with the closet, so every growing closet reaches the threshold. The app has no long analytic query for JIT to pay off on.

Every connection `connectionOptions` opens with timeouts (the pool, the CLIs, the boot's migrations, the cutout listener) now sends `options: '-c jit=off'` as a startup parameter: no extra round trip, and no change to a server other apps share. Measured on the scale persona (postgres 18.6, default settings, p50 of 12 requests in process): `GET /` 110.7 to 37.7 ms, `GET /today/ideas?page=2` 91.8 to 22.6 ms.

A PgBouncer in front of the database must now list `options` in `ignore_startup_parameters` (as it must the two timeouts), or connections are refused; ignored there, JIT stays as the server has it (`docs/operations.md`).

## 2027-01-01 — An `upstream-check` exemption's path may be `*`, and the blames run in parallel

Exemptions were per file, so each new route or page with the Fastify type import or a plain submit button failed `make upstream-check` on main, and blocked work that had touched none of those lines.

**Decision:** a path of `*` in `scripts/ci/upstream_exempt.txt` exempts a line in any file, only for a one-form line that new files keep needing (an import, a bare tag or utility row in the class sorter's order, a library idiom); a `*` entry nothing matches is stale like any other. Every other exemption stays per file. The blames run `UPSTREAM_JOBS` at a time (default half the CPUs), niced.

**Consequence:** inherited text matching a `*` entry is not reported wherever it turns up, which is what "has one form" already claims of it.

## 2027-01-01 — A wash has an Undo in its toast; the offline queue still has none

**Decision:** Mark washed (the laundry page and select mode) and a garment's Washed offer Undo, held by the server for 30 s like the calendar's Remove. It puts back a garment's earlier wash only while its last wash is still exactly the one undone. This replaces "washed has no undo" (2026-11-12, offline queued writes); `/washed` keeps its replay contract, a wash still never moves back through the normal writers, and a replayed tap, the API and MCP offer none.

**Why:** the laundry page opens with everything due ticked, so one tap marked the whole hamper clean for good, and dirty clothes were then suggested, planned and packed as clean.

**Consequence:** a restart or the 30 s loses the Undo; no wash history is kept.

## 2027-01-01 — A session asks the questions of its newest round that asked any

**Decision:** a later round without questions (the quiet close's, or a `finish_round` after one more option) leaves the earlier questions open on the session page, the inbox card and Today; a round with its own questions replaces them. `latestRound` in `list_sessions` and the API is unchanged.

**Why:** every reader took the latest round's questions, so an unanswered question turned read-only and stopped being counted 30 minutes after one more option.

**Consequence:** a question stays counted until the owner answers it or a newer round asks its own.

## 2027-01-01 — A reply to an agent's answer is a new request that follows it

**Decision:** `agent_request.follows_id` links a request to the answered one it replies to. It takes that request's subject and no question link, marks its answer seen, and `list_agent_requests` gives the agent up to five earlier exchanges. There is no thread record and no new state.

**Why:** agents start every conversation with no memory, so "the second one, please" reached them with no context. The machine, the claim and the push work unchanged on a new request.

**Consequence:** the key has no ON DELETE action, so a single request cannot be deleted while another follows it; today only account deletion removes requests.

## 2027-01-01 — A request names its outfit by a soft reference

**Decision:** `agent_request.outfit_id` has no foreign key, as `garment_id`: a read shows the subject only while the outfit exists and is the asker's, and a request does not hold an outfit (`outfitIsHeld`).

**Why:** outfits are deleted by several paths, some plain bulk deletes, and `ON DELETE SET NULL` would write a synced row without its owner's lock, which the sync triggers refuse.

**Consequence:** the changes feed can carry the id of a deleted outfit; a client resolves it against the outfits it holds.

## 2027-01-02 — A device keeps its reminders when its browser replaces the push subscription

**Decision:** a subscribe may name the endpoint it `replaces`, and this user's row moves there with its choices and the day's claims. A device the push service calls gone (404/410) is kept 90 days with `gone_at` when a reminder or the agent's rounds were on, and deleted otherwise. The page remembers its last accepted endpoint and account, renews a lost or stale-key subscription for that account alone without a tap, and says once when the browser insists on one.

**Why:** the choices hang on the endpoint, which the browser may change at any time: reminders stopped without a word, and turning notifications on again started with everything off. A changed VAPID key failed every send for ever while the page said "on".

**Consequence:** a phone not opened after the change still misses its reminders until the next page load (no `pushsubscriptionchange` handler yet). A subscription stored before this has no marker until its next page load, so one already lost is not renewed, and one already on an old key needs a tap.
