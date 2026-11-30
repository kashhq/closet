# Styling sessions: an agent's suggestions grouped into named sessions (#1359)

Status: design, 2026-11-30. Builds on #1358 (PR #1360: `withdraw_suggestion`, `update_need`, the
app's `withdrawn` dismissal reason and `withdrawn_by_token_id`), which lands first. The owner's
decisions on #1359 (2026-11-30), followed exactly here:

1. **Session actions are Set aside and Done only.** Bulk "add all" or "plan all" come later, if
   deciding item by item proves slow.
2. **A Today card when a session finishes**, replacing today's round card. Outfits stay under
   Outfits, badged with their session.
3. **Agents must open a session.** The suggestion tools require a session id and refuse without
   one, telling the agent to call `start_session`. There is no Unsorted bucket.
4. **The owner's dismissals stay global "never again"** across sessions; withdrawals (#1358) do not.

Section 12's open questions were decided on 2026-11-30 too (one changed: Set aside writes the app's
`session_set_aside`, never the owner's `not_now`), and the work is split into five PRs (section 14).
5. **Session actions are the owner's alone**, like `decide`.

Open questions these do not settle are collected in section 12, each with a recommendation.

## 1. The problem

A round is only a time range. It opens at an agent's first write and ends at `finish_round` or
after 30 quiet minutes (`src/web/wishlist/round-end.ts`). Its only record is an `agent_round` row
(owner, token, `since`, `finished_at`, summary), and its counts are whatever the owner's agent rows
in that range are. Every need, pick and proposed outfit lands in one flat inbox
(`/wardrobe/wishlist`) and one "From the agent" section on Outfits. So:

- a new piece of work ("Autumn office layers") sits beside a superseded plan's 26 needs, with
  nothing to tell them apart;
- two agents (or one agent in two conversations) working at once blur into one round: the second
  `finish_round` finds the first's rows inside its time range, or nothing;
- the owner can only decide item by item; "not this whole idea" is 26 taps;
- the agent cannot ask for, or read, feedback about one piece of work.

A **styling session** is the named unit of an agent's work: a title and brief, the needs, picks and
outfits it brought, the rounds in which it reported, and the owner's verdict on it.

## 2. The model

### 2.1 The row: `styling_session`

Not a synced table: the wishlist inbox is online only in the feed's coverage
(`src/web/sync/AGENTS.md`), and nothing a device must hold offline is a session. Owner-locked
writes anyway (the owner lock orders every agent write already).

| column | type | rule |
| --- | --- | --- |
| `id` | serial | |
| `owner_id` | int, FK `user` cascade | indexed with `state` |
| `token_id` | int, FK `personal_access_token`, `ON DELETE SET NULL` | the agent that started it (provenance and its label, `agentLabelSql`); indexed. A real FK is safe: the table is not synced (the soft-reference reason of 2026-11-14 is the garment's) |
| `title` | text | trimmed, 1..`SESSION_TITLE_MAX` (80); never changed after insert, so a badge in a cached page never goes stale |
| `brief` | text, null | the agent's intent, 1..`SESSION_BRIEF_MAX` (1000) |
| `request_id` | int, FK `agent_request`, `ON DELETE SET NULL`, null | the request it answers (section 9); indexed |
| `state` | text | `open`, `set_aside`, `done` (check) |
| `decided_at` | timestamptz, null | null exactly while `open` (check, as `option_group_decided_at_check`); the Set aside instant that Undo restores by |
| `created_at` | timestamptz | `now()` |

A partial unique index on `(owner_id, lower(title)) where state = 'open'` makes `start_session`
idempotent by title (section 4.1). Its name joins `UniqueConstraint` (`src/db/errors.ts`).

The session's **summary and open questions** are its latest round's, not columns of its own: the
agent says them at `finish_round`, so the round row carries them (2.3) and the session reads the
latest round that has a summary. One writer, no second copy to disagree.

### 2.2 States and the machine

A pure machine, `src/wardrobe/styling-sessions.ts` (the pure layer, like `agent-requests.ts`), one
writer `transitionSession` (2.5). The header holds this table, and `styling-sessions.spec.ts` every
edge and refusal.

```
            set-aside (something waits)          done (nothing waits)
   open ───────────────────────────▶ set_aside   open ──────────────▶ done
     ▲ ◀───────────── undo ───────────┘            ▲ ◀──── undo ──────┘
```

| transition | takes | writes |
| --- | --- | --- |
| `set-aside` | an `open` session with something waiting (2.4) | state `set_aside`, `decided_at` now; at the same instant every waiting item of the session dismissed `session_set_aside` (2.5) |
| `done` | an `open` session with nothing waiting | state `done`, `decided_at` now; nothing else |
| `undo` | a `set_aside` session | state `open`, `decided_at` null; exactly the items set aside at its `decided_at` restored |
| `undo` | a `done` session | state `open`, `decided_at` null |

Refused (409 `refusal.session.*`): `set-aside` with nothing waiting ("Nothing in this session waits
on you: Done finishes it"), `done` with something waiting ("Decide or set aside what is still open
first"), any move from a state that does not take it (a stale page, a double tap). So the card
offers exactly one of the two, never both: Set aside while something waits, Done once nothing does.
That keeps Done meaning "I decided all of it" and Set aside meaning "not this", which is what the
agent needs to tell apart (section 4.4).

**What an agent may write**: only into an `open` session. Every agent write checks it under the
owner lock in the same statement as the write (`create_option_group`'s insert, `markSuggestion`,
`proposeOutfit`), so a Set aside committed during a slow product fetch rolls the fetched garment
back like a need decided meanwhile does today.

### 2.3 Relation to `agent_round`: extend, not replace

`agent_round` gains `session_id` (FK `styling_session`, no action on delete; indexed with
`finished_at`, which replaces the owner's index as the round reader's) and `questions` (`text[]`,
null, at most `SESSION_QUESTIONS_MAX` 3 of `SESSION_QUESTION_MAX` 200 characters, a check). A
round becomes **a session's** round: its window is (that session's previous round's end,
`finished_at`], and its counts are that session's rows in the window.

**Why not replace rounds with sessions.** A session outlives its rounds. The agent comes back next
week, reads the feedback, adds two options to the same session, and reports again. That report is
what notifies, what Today says and where the feedback cursor moves; a session cannot "finish" twice,
and folding those into the session row would put a time series in one row's columns.

**Why not link by time only.** Two sessions open at once overlap in time, so "the rows in the
round's range" cannot say whose they are. The id has to be on the rows (2.4) and on the round.

### 2.4 Which rows carry a session id

| row | column | why |
| --- | --- | --- |
| `option_group` (a need) | `session_id`, FK no action, indexed (`option_group_session_id_status_index`) | a need is the unit the agent creates in a session |
| a pick (garment with `suggested_at`) | **none**: its group's | a pick is always in a group (`suggest_garment` takes `groupId`), so a column would be a second source of truth that can disagree with its need's. It also keeps `garment`, a synced table with a soft-reference rule, out of the change |
| `outfit` with `proposed_at` | `session_id`, FK no action, indexed; check `session_id is null or proposed_at is not null` | the agent's outfit; a person's outfit has none |
| `agent_round` | `session_id` (2.3) | |
| a lone suggestion (no group) | none (decided, section 12.1) | no tool makes one today; only legacy rows from before needs existed |

**No `ON DELETE` action on any of them, on purpose.** Sessions are never deleted, only with their
owner's account (whose cascade takes the rows too, checked at the statement's end). A cascade from
`styling_session` into `outfit` would be an outfit deletion that bypasses `deleteOutfit` and erases
wears (Outfits, Gotchas).

**Waiting** (2.2, Set aside, Done) is one predicate, `sessionWaitingSql` (`src/web/wishlist/
sessions.ts`): an open need of the session (with wanted picks or still looking), or an agent outfit
of the session that `agentOutfitWaiting` holds. A need chosen and not bought is **not** waiting on
a decision: it is in Ready to buy, which stays global and badged (section 6.1), and it stays there
after Done.

### 2.5 The writer: `transitionSession`

`src/web/wishlist/sessions.ts`, in `ownerTransaction` (the owner lock first, as `decide`):

1. Read the session, its groups with their picks (the shape `decide` reads) and its waiting
   outfits, in one statement.
2. Ask the machine (2.2) for the session, and for each item ask the **existing** machines: each
   group a new machine decision `set-aside-group` (the app's `session_set_aside`, out of
   `OwnerDecision`, as #1358's withdraw kinds are), each outfit `look-reaction`'s decline with the
   same app reason. No item rule is restated in the session writer.
3. Write the answer in one statement (data-modifying CTEs, as `decide`): the session row, the
   groups, the outfits.

So Set aside is three statements for 26 needs, not 52. That needs `decide`'s read and write
generalised to many groups (`decideMany(tx, ownerId, decisions)`, the same CTEs over an id list),
and `reactToOutfit`'s to many outfits; `decide` and `reactToOutfit` become the one-item case of
each, so there is still one writer of those columns.

The items share the session's `decided_at`: groups' `decided_at`, outfits' `reacted_at`. **Undo**
restores exactly the groups dismissed `session_set_aside` at that instant (`undo-group`) and the
outfits declined `session_set_aside` at it (the reaction machine's undo). A need the owner set aside on its own
earlier keeps its own instant and stays set aside, the rule `choiceSiblings` uses already. Picks
are not touched by either move: a dismissed need hides its open picks and its Undo shows them, as
today. A withdrawal (#1358) is not waiting, so Set aside never touches one and Undo never restores
one.

**`session_set_aside` is an app reason, like #1358's `withdrawn`** (owner decision, 2026-11-30): a
bulk Set aside means "not this batch", never "never this item"; only a per-item Not for me teaches
never again. So:

- `DISMISS_REASONS` and the outfit's reasons gain it; it stays out of `OWNER_DISMISS_REASONS` and
  `OUTFIT_DISMISS_REASONS`, so no page or API form posts it. The `option_group` and `outfit`
  dismissed-reason checks are recreated with it (A1's migration). Picks are not written, so the
  garment's check is unchanged.
- Hidden from every open list by construction: the need is `dismissed`, the outfit declined, the
  same reasoning as #1358's table (no `wanted()` or `status = 'open'` reader changes).
- **Not never again**: the readers #1358 teaches to skip `withdrawn` skip it too:
  `createOptionGroup`'s name guard (`sameNameNeedSql`), `suggestedProductsSql` (a pick under a need
  set aside with its session, not itself dismissed by the owner, may be suggested again),
  `proposeOutfit`'s declined-garments refusal, and `feedback.ts` (not reported as an owner
  decision; the agent reads the verdict from `list_sessions`' state). A per-item Not for me inside
  the session before the Set aside keeps its own reason and instant, so it still teaches.
- The inbox shows these under the session's past page, not in "N set aside" (that section is the
  owner's word on items); `list_suggestions` gives them a `sessionSetAside` section, as #1358's
  `withdrawn`.
- The owner's Undo (2.2) is the only way back; the owner's Not for me on one is refused (not open).

Logging: one `logOp` per transition, `session.set_aside` / `session.done` / `session.reopened`,
with `sessionId`, `needs` and `outfits` counts,
`surface`. Never the title or brief (the agent's text, like a request's body).

## 3. Migration (PR A1: 0079, after #1358's 0078)

Starts with `SET LOCAL lock_timeout = '5s';` and a breakpoint.

1. Create `styling_session` with its checks, FKs and indexes.
2. **One "Earlier suggestions" session per owner** who has any `option_group`, any outfit with
   `proposed_at`, or any `agent_round`: `token_id` the newest of those rows' tokens that still
   exists (else null), `created_at` the oldest row's time, `state` `open` when anything of it
   waits (2.4's predicate, written out in SQL), else `done` with `decided_at` `now()`. The title is
   stored data, like a seed persona's names; the app is English only.
3. `option_group.session_id`, `agent_round.session_id` and `questions`, `outfit.session_id`:
   added nullable, then backfilled to the owner's Earlier session.
4. `outfit` is synced: the backfill sets each owner's lock mark first, as `0053_outfit-origin.sql`
   does (`closet.locked_owners`), so the triggers stamp it. Each owner's revision moves once and a
   device's next sync resends its agent outfits, now with `sessionId`. Harmless and intended.
5. Abort the boot (raise) if any row is left null, or an owner's rows would land in another
   owner's session: no app path makes either.

**NOT NULL is PR B1's migration, not A1's.** The old image inserts needs and rounds without a
session id; with NOT NULL in A1, a rollback would fail every `create_option_group`, every
`finish_round` and the quiet close every minute (a `QuietCloseFailed` alert). A1's and A2's writers
always set it. B1's migration first files any null rows into the owner's Earlier session (creating it if
missing), then sets `option_group.session_id` and `agent_round.session_id` NOT NULL. By then A1 and A2 have
deployed and been seen working.

**Rollback of A1 or A2**: additive; the old image boots and ignores the columns. Its rounds and
needs land with a null session, which B1's migration files away. **Of B1**: the old A2 image writes the
column, so NOT NULL holds.

Proved by hand on a copy of production's rows in the PR (a shipped migration gets no spec,
`src/db/AGENTS.md`): production has one owner with the 2026-10-05 plan's needs, so one Earlier
session, `open`.

## 4. MCP tools (PR A1: 4.1, `list_sessions`, 4.6; PR A2: the rest)

### 4.1 `start_session` (writes)

`start_session(title, brief?, requestId?)` answers `{ id, alreadyOpen? }`. Description: "WRITES:
opens a styling session, the named piece of work every need, option and outfit you suggest belongs
to ("Autumn office layers"). The owner sees each session as its own card and can set it aside
whole. Call it once per piece of work, then pass its id as sessionId to create_option_group,
suggest_garment, suggest_outfit and finish_round. An open session of the same title is answered,
not duplicated (alreadyOpen). Name a request you are answering (requestId, from
list_agent_requests) to link it."

- One statement with the owner lock folded in (`ownerLockCte`): the cap check, the title's open
  twin, the insert.
- **Cap**: at most `MAX_OPEN_SESSIONS` (5) open sessions per owner that hold something (an empty
  one does not count and is not shown, so a retried or abandoned start costs nothing). Past it,
  409 `refusal.session.tooMany`: "The owner has 5 sessions open. Add to one of them (list_sessions)
  or ask them to finish one." Amended in A2 (#1372): the same refusal for an empty session's first
  need or outfit past the cap, judged in that write's statement.
- **Empty sessions** (amended in A2, #1374): a start deletes the owner's open sessions still empty
  30 minutes after they started (`EMPTY_SESSION_TTL_MS`), but the twin it answers, whose clock
  restarts. So the lock is `start_session`'s own statement, not folded (2 more statements).
- `requestId` names the caller's own request in any state but withdrawn, else
  `NotFound('agentRequest')`.
- `logOp` `session.started` (`sessionId`, `tokenId`, `requestId`).

### 4.2 The session id on every suggestion write

`create_option_group`, `suggest_garment`, `suggest_outfit` and `finish_round` take a required
`sessionId`. (`suggest_outfits` is the gallery's read of ideas, not a suggestion; it is unchanged.)

- **Missing**: the zod schema refuses it before the tool runs, with a custom message, so the SDK's
  `-32602` names the fix: "Every suggestion belongs to a styling session: call start_session(title,
  brief) once for this piece of work, then pass its id as sessionId."
- **Unknown or another owner's**: `NotFound('session')`, "Session not found".
- **Not open**: 409 `refusal.session.closed`: "The owner set this session aside" or "The owner
  finished this session", each ending "start a new session for new work".
- **`suggest_garment`'s need in another session**: 409 `refusal.session.otherNeed`: "Need 12 is in
  the session \"Earlier suggestions\" (id 3): pass that sessionId, or create the need in this
  session." The pick lands in its need's session, always.
- **`create_option_group`'s name guard stays owner-wide** (decision 4 for names the owner set
  aside; for open and chosen ones it is deduplication). A clash's 409 now names the need's session
  too. A need in a session set aside, or withdrawn (#1358), frees its name.
- `withdraw_suggestion` and `update_need` (#1358) take no session id: the need or pick names it,
  and nothing in a set-aside or done session is open to withdraw or update.

### 4.3 `finish_round` per session

`finish_round(sessionId, summary?, questions?, feedbackUntil?)` ends **that session's** round:
`finishRound(db, ownerId, sessionId, round)` counts the session's outfits waiting and wanted options
of its open needs in (its previous round's end, now], inserts the round with `session_id`, summary
and questions, and moves the token's feedback cursor as now. `questions` (at most 3): "What you
need the owner to tell you before the next round; shown on the session's card. They answer through
Ask your agent." Two sessions finish independently; the owner lock still orders them. As built
(A2): a session not the owner's is `NotFound('session')`; one the owner left is not refused (its
counts are what still waits, usually nothing), so the call still ends the feedback read.

### 4.4 Reads

- **`list_sessions`** (read): the owner's sessions, open first, then past by `decided_at` desc,
  at most 20 with a `before` cursor; `state?` filters. Each: id, title, brief, state, agent label,
  `createdAt`, `decidedAt`, `requestId`, the latest round (`finishedAt`, `summary`, `questions`),
  and counts (needs open, still looking, ready to buy, outfits waiting, decided). The description
  says what each state means to the agent: `done`, the owner decided all of it (the feedback says
  how); `set_aside`, the owner turned this batch down, not its items: they are set aside
  `session_set_aside` and may be suggested again in another session (only a per-item reason means
  never again).
- **`list_suggestions(sessionId?)`**: every need and outfit gains `sessionId`; with the argument,
  only that session's (`readInbox` with a session filter, the same statement).
- **`get_suggestion_feedback(sessionId?)`**: every item gains `sessionId`; with the argument, only
  that session's decisions, purchases and wears. **The cursor stays per token and global**: a
  scoped answer carries no `until` (`until: null`, the description says so), so it can never move
  the cursor past another session's feedback. `finish_round`'s `feedbackUntil` is the `until` of an
  unscoped read (decided, section 12.4).
- **`INSTRUCTIONS`**: step 4 becomes "start_session for this piece of work (or continue one from
  list_sessions)"; steps 4 to 8 pass its id; step 8 is `finish_round` for each session worked on.
  The read-only variant names `list_sessions` among the reads.

### 4.5 Read-only tokens

`start_session` and the writes are `writes: true`, so a read-only token never lists them (`scopedTools`);
`list_sessions` and the scoped reads are `writes: false` and join `mcp-statements.spec.ts`'s
read-only digest run.

### 4.6 `operations.ts`

`MCP_WRITES`: `start_session: { ...AGENT_ROUND, attribution: AGENT }`. The existing four keep their
lines.

## 5. The quiet close, per session (PR A2)

`quietRounds` finds **(owner, session)** pairs instead of owners: the writes CTE takes the session
(an outfit's own `session_id`; a pick's through its group, a join to `option_group` on its primary
key), `newest` is `distinct on (owner_id, session_id)`, and the last round is the session's
(`agent_round_session_id_finished_at_index`). `closeQuietRounds` calls `finishRound` per pair, logs
each with its session id and notifies them in one batch. Still one statement across owners each
minute; the join adds a primary-key lookup per agent garment, household-sized (the read's own
comment already says so). `agent-round-close.spec.ts` gains two sessions of one owner closing
independently, and one closing while the other is mid-write.

## 6. The inbox (PR B1: 6.3's routes; PR B2: the rest)

### 6.1 `GET /wardrobe/wishlist`

Grouped by session; one markup, phone first.

1. **Ready to buy** (global, as now), each need badged with its session's title.
2. **A section per open session that holds something**, newest activity first (its latest round's
   `finished_at`, else its newest write), so Earlier suggestions falls to the bottom by itself.
   Each: the title, the agent's badge, the latest summary, the open questions (a `<details>`, at
   most 3), counts ("4 needs · 2 still looking · 3 outfits"), its **top 3 needs** as today's cards
   (most unlocks first, then rank), "All 6 needs" to the session's page, "3 outfits" to Outfits
   filtered to the session (decision 2: outfits stay there), and its one session action (Set
   aside, or Done once nothing waits: 2.2).
3. **Your wishlist** (the agent is still looking for moves into each session's section, since a
   still-looking need is a session's), **N set aside** and #1358's **N withdrawn**
   (global, each row badged with its session).
4. A **Past sessions** link (count) to the list (6.4).

On desktop (`lg`) the session sections sit two to a row (`PAIR_GRID`), so two sessions compare side
by side, which is the owner's ask.

**Reads**: still 2 statements (the session, one `selectScalars`): the sessions JSON (with the
latest round by a lateral join) joins the existing needs JSON. "Unlocks N" is computed for every
wanted pick of every open need, exactly today's set, so the worst case does not grow; the paging
(`GROUPS_PAGE_SIZE`, the `more` sentinel) moves to the session's page, since the inbox now shows
at most 5 × 3 need cards. `New from the agent` names sessions as well as needs.

### 6.2 A session's page: `GET /wardrobe/wishlist/sessions/:id`

The title, brief, agent, request link (section 9), every round's summary newest first (the
session's history), the open questions, then its needs in today's sections scoped to it (the agent's
picks with unlocks, paged with the sentinel `GET .../sessions/:id/more?page=`, Ready to buy, still
looking, set aside, withdrawn), and its outfits as a count linking to Outfits. Unlocks are computed
only for this session's picks, so it is cheaper than the inbox. A past session shows the same page
as history: every need in its final state, the verdict and its date, and Undo for the owner (2.2).
2 statements.

### 6.3 Session actions

`POST /wardrobe/wishlist/sessions/:id/set-aside`, `/done`, `/undo`: each one `transitionSession`,
a `PostForm` (disabled offline with the reason, as every decision), the owner's alone
(`authorizeWardrobe` `own`: a grantee with `?ownerId=` a 403, without it the id is not in their
wardrobe, a 404), answering 303 to `returnTo` (`safeReturnTo`) with `?decided=session-set-aside`
(or `-done`) and `session=<id>` for the toast, whose Undo is a `PostForm` to `/undo`. One tap, no
confirm: the Undo is the safety (decision 1's "one instant, one Undo"). The session page's verdict
line carries the same Undo for as long as the session is past.

### 6.4 Past sessions: `GET /wardrobe/wishlist/sessions`

Done and set-aside sessions, newest verdict first, `?before=` keyset (lenient, as the requests
list), each row: title, agent, verdict and date, counts (chosen, bought, set aside), linking to its
page. 2 statements.

### 6.5 Offline

The warm list (`src/web/shell/warm-list.ts`) adds each open session's page (page 1) within
`WARM_WISHLIST_CAP`, after the inbox and before the needs' pages; past sessions are only kept, as a
set-aside need is. The inbox stays a stale-while-revalidate tab root: the sections are rendered from
data, and the static-markup rule for the bare page holds (New from the agent stays a fragment).
Every session action is network-only (`data-needs-network`): a verdict on a whole session is not an
outbox kind.

## 7. Today (PR C)

The round card (`agentRoundSql`) becomes **the session card**: `sessionRoundsSql(ownerId)`, one
scalar in `readDay`'s statement as now, the sessions whose latest round still has something waiting
(the round's counts, live), newest round first, at most `TODAY_SESSIONS` (3), then "N more" to the
inbox. A row: "<agent> · Autumn office layers: 3 outfits, 7 pieces to consider", its summary, Review
to the session's page. One session reads exactly like today's card plus its title. The needs
fallback card (`needsToDecideSql`) is unchanged. The push (`notifyRounds`) names the session:
title "<agent> finished a round", body "Autumn office layers: 3 outfits, 7 pieces", URL the session
page; `roundReviewPath` goes to Outfits filtered to the session when the round brought outfits, else
the session page. Today's height budget in `ci-e2e` is checked with three rows.

## 8. Outfits badged with their session (PR C)

The From the agent cards (`agent-cards.tsx`) and the outfit page show "From <session title>" linking
to the session's page; the read joins the title in the tab's existing statement (2 stays 2). Titles
never change, so a cached copy never shows a stale one. `GET /outfits?session=<id>` filters the From
the agent section to one session (URL state, lenient: an unknown or another's id shows all, never a
400, as `?week=`). Bare `/outfits` stays byte-stable.

## 9. Ask your agent (PR C)

- **The request a session answers**: `start_session(requestId)` stores it (4.1). The request's page
  (`GET /requests/:id`) lists "Opened <title>" for each session naming it, linking to the session;
  the session's page links back. The link lives on the session, which is not synced, so
  `agent_request`, its feed shape and its triggers are untouched.
- **Asking about a session**: the session's card and page carry the `AskAgent` sheet with the
  session as its subject, which is how the owner answers its open questions (decided, section 12.5:
  this adds `session_id` to `agent_request`, a synced table).

## 10. Sync, export, API parity, authorization

- **Sync**: `styling_session` is not synced (2.1). `outfit` is: its feed shape and API resource gain
  `sessionId` (nullable). The feed carries the id only (a title is another table's), the client
  reads sessions online. `READ_COVERAGE` gains the new GETs as online only, "the wishlist's needs and
  the agent inbox" row extended.
- **Export**: the JSON bundle gains `stylingSessions` (columns minus owner and token, the
  `EXPORT_GROUP_COLUMNS` rule) and `optionGroups` gain `session_id`; the CSV's `option_group` column
  is unchanged. `wardrobe-export.spec.ts` fills them.
- **API** (`src/web/wishlist/api-routes.ts`, PR B1): `GET /api/v1/styling-sessions` (open first, then
  past, keyset), `GET /api/v1/styling-sessions/{id}` (the page's read: its needs in sections, its
  rounds), `POST /api/v1/styling-sessions/{id}/decisions` (`set_aside`, `done`, `undo`). One
  decisions route per resource follows `decideWishlistNeed` and `decideWishlistGarment`; each owner
  action is a value of it. `GET /api/v1/wishlist` gains `sessionId` per need and the `sessions`
  summaries. `PAGE_WRITES`: the three page routes, `{ api: 'decideStylingSession' }`.
- **Authorization**: every session action is the owner's (decision 5): `own`, a grantee's
  `?ownerId=` a 403, an unseen id a 404 (Refusals do not reveal ids). A VIEW or MANAGE grantee
  reads the sessions of a wardrobe shared with them (titles, briefs, summaries and questions, as
  they read the agent's notes, owner decision 2026-10-05), with no forms and no unlocks; the API
  reads likewise. Agent tokens: always the caller's own wardrobe (no `ownerId`, as every
  suggestion tool). Matrix rows in `authorization-wardrobe.spec.ts`.

## 11. Statement budgets and tests

| read or write | statements |
| --- | --- |
| inbox, session page, past list | 2 each (session + one `selectScalars`) |
| `transitionSession` (any item count) | lock, read, write: 3 (+ the session's) |
| `start_session` | begin, lock, 1, commit (A2: the prune needs the lock as its own statement) |
| `finish_round`, quiet close | unchanged |
| Today, Saved tab | unchanged (a scalar replaced, a join added) |
| `list_sessions` | 1, pinned in `mcp-statements.spec.ts` |

**Unit** (`ci-unit`): `src/wardrobe/styling-sessions.spec.ts`, every edge and refusal of 2.2;
`round-text.spec.ts`, the session card and push text.

**Integration** (`ci-db`):

- A, `mcp-sessions.spec.ts`: `start_session` (alreadyOpen by title, any case; the cap; an empty
  session not counted; `requestId` another's a 404); each write without `sessionId` (the message),
  with another owner's (404), a set-aside or done one (409), `suggest_garment` across sessions
  (409); a Set aside committed during `suggest_garment`'s fetch rolls the garment back
  (`mcp-agent-races.spec.ts`, which has the link sites); two
  sessions' `finish_round` each counting only their own rows; feedback and `list_suggestions`
  scoped, a scoped feedback's `until: null`; read-only `tools/list`. `agent-round-close.spec.ts` per
  session (section 5). `migrations.spec.ts` (drift, index names).
- B, `agent-inbox.spec.ts` extended: sections and order; the session page's paging; Set aside's rows
  at one instant, its Undo restoring exactly those (an earlier own `not_now` stays, a withdrawal
  stays); a need and a product of a set-aside session suggested again in a new one, and absent from
  the feedback; Done refused while waiting and Set aside refused with nothing waiting; the past list;
  every statement count above; the warm list; the export; a grantee's read with no forms; the API
  twins and `api-statements.spec.ts`; the NOT NULL migration's assumption (proved by hand).
- C, `agent-round.spec.ts` (Today's rows per session, the push's title, body and URL);
  `agent-requests.spec.ts` (a request's page lists its session); Outfits' badge and `?session=`
  (lenient).

**Browser** (`ci-e2e`, 390 px, held by its time budget): one scenario, two sessions open, Set aside
one, the toast's Undo brings it back (what only a browser shows: the toast, the PostForm swap and
the two sections' layout); Today's height budget with three session rows.

## 12. Decided 2026-11-30

The owner accepted 1 to 5, 7 and 8 as recommended and changed 6:

1. **Lone suggestions** (legacy only, no tool makes one) stay outside sessions, in Your wishlist
   with their "From the agent" badge. Phase 3's singles, if built, add `garment.session_id` then.
2. **`MAX_OPEN_SESSIONS` is 5**, and an empty session is not counted or shown.
3. **Done only once nothing waits, Set aside only while something does** (2.2). A need chosen and
   not bought does not block Done; it stays in Ready to buy.
4. **No feedback cursor per session.** The cursor stays per token; a scoped read answers
   `until: null`, so it never moves the cursor.
5. **A session may be a request's subject** (C): `agent_request.session_id`, the subject check and
   the feed shape's `sessionId`, so the owner answers a session's open questions in the app.
6. **Changed: Set aside writes the app's `session_set_aside`, never the owner's `not_now`.** A bulk
   Set aside means "not this batch", not "never this item": hidden from open lists, owner-undoable,
   not counted by the never-again checks and not told as an owner decision (2.5). Only a per-item
   Not for me teaches never again.
7. **Any of the owner's agent tokens may write into a session**; `start_session`'s token names its
   agent, and each row keeps its own.
8. **No renaming a session**: a fixed title keeps cached badges true.

## 13. Risks

- **Agents that ignore sessions**: the refusal text names the fix, and `INSTRUCTIONS` change in the
  same PR, so a stale prompt fails loudly at its first write, not silently into a bucket.
- **The name guard across sessions** can make a new session collide with Earlier suggestions' 26
  needs. The 409 names the session; #1358's withdrawal and the owner's Set aside of Earlier
  suggestions (`session_set_aside`, not never again) both free the name.
- **A reader that forgets `session_set_aside`** would treat a bulk Set aside as never again (safe:
  it refuses, never shows) or tell it as feedback. The same reader list as #1358's `withdrawn`;
  B1's specs cover each.
- **Rollback** is safe only because NOT NULL waits for B1 (section 3). B1's reason is additive like
  #1358's: an old image reads a `session_set_aside` row as set aside with an unknown reason.
- **The outfit backfill moves revisions**: every device resyncs its agent outfits once. Intended.
- **The quiet close's join** grows its minutely read by a primary-key lookup per agent garment.
  Household-sized; the read's comment already says it is not a pattern for unbounded tables.
- **Today's height budget**: three rows may exceed the publisher's height check; `make ci-e2e` runs
  before merge (the 2026-11-27 lesson).

## 14. Implementation

Five PRs, none L. Each lands and deploys before the next starts, except C after B2.

| # | PR | Size | Depends on |
| --- | --- | --- | --- |
| A1 | Schema and migration 0079 (2.1, 2.3, 2.4, 3), `start_session`, `list_sessions`, the export | M | #1358 merged |
| A2 | The session id required on the suggestion writes, `finish_round` and the quiet close per session, scoped reads, `INSTRUCTIONS` | M | A1 |
| B1 | Migration (NOT NULL, `session_set_aside`), the session machine, `transitionSession` over `decideMany` and batched reactions, the never-again readers, the action routes and the API | M | A2 deployed |
| B2 | The inbox grouped by session, the session page, past sessions, the toast's Undo, the warm list | M | B1 |
| C | Today's session card and push, Outfits' badge and `?session=`, the request links and the session subject | M | B2 |

**Acceptance criteria:**

- **A1**
  - `styling_session` and the nullable columns of 2.3 and 2.4, every FK indexed, the open-title
    unique index in `UniqueConstraint`.
  - 0079 with the Earlier backfill (the outfit's under the lock mark), aborting on a null or a
    cross-owner row; proved on a copy of production's rows in the PR.
  - `start_session` (one statement, the cap, title idempotency, `requestId`) and its `MCP_WRITES`
    line; `list_sessions`, pinned in `mcp-statements.spec.ts`.
  - Until A2, the existing writers file new rows into the owner's newest open session, else a new
    Earlier one (the bridge A2 removes), so nothing is written null.
  - The export's `stylingSessions` and `session_id`; `wardrobe-export.spec.ts`.
  - `migrations.spec.ts` (drift, index names); `tools.md`; `suggestions.md`'s model section; a
    decisions.md entry for the round-extends choice.
- **A2**
  - `sessionId` required on `create_option_group`, `suggest_garment`, `suggest_outfit` and
    `finish_round`, with the zod message (A1 already takes it optional on the first three, with the
    404, the `refusal.session.*` 409s and each check in its write's statement); the bridge gone.
  - `finishRound` and `quietRounds` per session; `finish_round` takes `questions`.
  - `list_suggestions` and `get_suggestion_feedback` scoped, every item with `sessionId`; a scoped
    feedback answers `until: null`.
  - `INSTRUCTIONS` and README's "Styling with an agent".
  - `mcp-sessions.spec.ts` (section 11's A cases), `agent-round-close.spec.ts` per session, the
    read-only `tools/list`.
- **B1**
  - The migration: null rows filed into Earlier, NOT NULL on `option_group.session_id` and
    `agent_round.session_id`, the `option_group` and `outfit` reason checks with
    `session_set_aside`.
  - `src/wardrobe/styling-sessions.ts` and its spec; the `set-aside-group` machine decision outside
    `OwnerDecision`; `decideMany` and the batched reaction writer, `decide` and `reactToOutfit` their
    one-item case; three statements for any count.
  - The readers of 2.5 skip `session_set_aside` (name guard, products, outfits, feedback), each
    with a spec; `list_suggestions`' `sessionSetAside`.
  - `POST /wardrobe/wishlist/sessions/:id/set-aside`, `/done`, `/undo` and their `PAGE_WRITES`
    lines; the API routes of section 10, `READ_COVERAGE`, `openapi.json`, `api-statements.spec.ts`;
    the authorization matrix rows. No inbox markup yet (B2 renders the buttons).
  - The machine's header table and `suggestions.md`'s Sessions section.
- **B2**
  - The inbox of 6.1 (still 2 statements), desktop's side-by-side sections, the session page and
    its paging, the past list, the toast with its Undo.
  - The warm list (6.5); a grantee's read with no forms.
  - `agent-inbox.spec.ts`'s B cases and statement counts; the 390 px scenario; `make ci-e2e` before
    merge.
- **C**
  - `sessionRoundsSql` on Today (a scalar replaced, the count unchanged) and the push text and URL.
  - The badge and `?session=` on Outfits; bare `/outfits` byte-stable.
  - `start_session`'s request shown on the request's page; the session subject on `agent_request`
    with the feed shape and `api-changes.spec.ts`.
  - Today's height budget with three rows; Today's and Requests' area docs.
