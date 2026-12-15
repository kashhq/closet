# Work loop profile (closet)

The coordinator's reference for the claude-kit `work-loop` skill. It overrides the skill's bundled
`REPOS.md` closet profile, which still describes the local gate and `closet_merge_queue.sh`. Both
were retired by devkit's 2026-11-02 change (no pre-merge gate, the publisher's check_tree proves
main), and devkit's merge scripts went on 2026-12-15.

- **Worker / branch:** `core:implementer` or `general-purpose`, branch `<n>-<slug>`, one git
  worktree per issue at `.claude/worktrees/<branch>`.
- **Setup (worktree):** `export PATH=$HOME/.local/share/mise/installs/node/22.23.3/bin:$PATH`,
  then `make install` (it sets the hooks and fills `devkit/` from the pin: closet no longer vendors
  devkit, #532), then `npm ci`.
- **Worker env:** a Playwright port per worker (`PORT=3100 + issue mod 900`). Never
  pattern-kill processes (another worker's server dies too).
- **Fast checks:** the spec being worked on, then `make ci-quick ci-unit ci-db` (each brings its
  own throwaway Postgres container), plus `PORT=<own> make ci-e2e` when a page or `public/js`
  changed. **Also run the touched integration specs under the shifted clock** (the gate's
  `clock-db` jobs, 30 and 365 days: `GATE_JOBS_CLOCK` in `scripts/ci/gate_plan.sh`). Only the
  publisher runs those jobs, and a date-dependent spec turned main red on 2026-11-13 (#581).
- **Slots: two.** Three or more full suites at once put this 10-core Mac at load 27 (2026-11-13),
  about twice the tiers' usual times (ci-db 110 s, ci-e2e 180 s).
- **Review:** one round: `@codex review` on the PR, or an in-session reviewer agent when Codex
  is at its limit. Answer its findings once, fixes in one push. Docs-only PRs owe none. Plans for
  auth, security and migrations get a Sonnet plan check
  before code; it caught a deadlock, a token race and a CSRF hole on 2026-11-13.
- **Merge:** `gh pr merge <n> --squash --delete-branch --match-head-commit <sha>` on the
  reviewed head. Remove the worktree only after GitHub reports MERGED (a refused merge once had its
  branch deleted by a chained cleanup). The owner granted standing merge authority on 2026-11-12. No auto-merge,
  merge driver or sweeper: main has no required checks.
- **Deploy:** automatic. The publisher host runs check_tree on main within its 3 h window,
  moves `latest`, and the hourly autoupdater pulls it. A red main files a `main-red` or `flaky`
  issue. A new env var still needs its homelab `stacks/closet` line.
- **Migrations:** Drizzle. The later branch deletes its migration and regenerates it; never
  hand-merge the journal. One migration-adding issue in flight at a time.
- **Headless worker:** not enrolled.
- **Ledger:** `~/.local/state/closet-gate/ledger.tsv`.
- **Backlog order (2026-11-13):** the pinned epic #631 (milestone `0.1`), from the pre-0.1 audit
  (`docs/reports/2026-11-13-pre-0.1-audit.md`, `-findings.json`). Work its checklist in order; its
  `agent-blocked` issues wait on the owner's answer in the issue. Read an issue's finding ids in the
  findings file before briefing: the evidence and file:line are there.
- **One tier per worktree:** two `ci-db`/`ci-e2e` runs in one worktree destroy each other's
  Postgres (the container name is the worktree path's hash), which reads as ECONNREFUSED or random
  500s. Never run a verify runner beside a worker in its worktree (devkit friction, #490).
- **Re-review after a fix:** one round is the rule; for auth, money, sync or rate-limit fixes
  have a reviewer agent read the new head before merging.
- **An unexplained 500 is never "load":** capture the server error before calling a failure flaky
  (#620 was first misread as a container collision).

