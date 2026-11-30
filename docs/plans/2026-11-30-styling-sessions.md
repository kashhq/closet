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
| `set-aside` | an `open` session with something waiting (2.4) | state `set_aside`, `decided_at` now; at the same instant every waiting item of the session set aside `not_now` (2.5) |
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
| a lone suggestion (no group) | none (section 12, Q1) | no tool makes one today; only legacy rows from before needs existed |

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
   group `decideSuggestion(group, { kind: 'dismiss-group', reason: 'not_now' })`, each outfit
   `look-reaction`'s decline with `not_now`. No item rule is restated in the session writer.
3. Write the answer in one statement (data-modifying CTEs, as `decide`): the session row, the
   groups, the outfits.

So Set aside is three statements for 26 needs, not 52. That needs `decide`'s read and write
generalised to many groups (`decideMany(tx, ownerId, decisions)`, the same CTEs over an id list),
and `reactToOutfit`'s to many outfits; `decide` and `reactToOutfit` become the one-item case of
each, so there is still one writer of those columns.

The items share the session's `decided_at`: groups' `decided_at`, outfits' `reacted_at`. **Undo**
restores exactly the groups `dismissed` `not_now` at that instant (`undo-group`) and the outfits
declined `not_now` at it (the reaction machine's undo). A need the owner set aside on its own
earlier keeps its own instant and stays set aside, the rule `choiceSiblings` uses already. Picks
are not touched by either move: a dismissed need hides its open picks and its Undo shows them, as
today. A withdrawal (#1358) is not waiting, so Set aside never touches one and Undo never restores
one.

Logging: one `logOp` per transition, `session.set_aside` / `session.done` / `session.reopened`,
with `sessionId`, `needs` and `outfits` counts,
`surface`. Never the title or brief (the agent's text, like a request's body).

## 3. Migration (PR A: 0079, after #1358's 0078)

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

**NOT NULL is PR B's migration, not A's.** The old image inserts needs and rounds without a
session id; with NOT NULL in A, a rollback would fail every `create_option_group`, every
`finish_round` and the quiet close every minute (a `QuietCloseFailed` alert). A's writers always
set it. B's migration first files any null rows into the owner's Earlier session (creating it if
missing), then sets `option_group.session_id` and `agent_round.session_id` NOT NULL. By then A has
deployed and been seen working.

**Rollback of A**: additive; the old image boots and ignores the columns. Its rounds and needs
land with a null session, which B's migration files away. **Of B**: the old A image writes the
column, so NOT NULL holds.

Proved by hand on a copy of production's rows in the PR (a shipped migration gets no spec,
`src/db/AGENTS.md`): production has one owner with the 2026-10-05 plan's needs, so one Earlier
session, `open`.

## 4. MCP tools (PR A)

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
  or ask them to finish one."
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
- **`create_option_group`'s name guard stays owner-wide** (decision 4 for set-aside names; for open
  and chosen ones it is deduplication). A clash's 409 now names the need's session too. A
  superseded need in an old session is the agent's to withdraw (#1358), which frees the name.
- `withdraw_suggestion` and `update_need` (#1358) take no session id: the need or pick names it,
  and nothing in a set-aside or done session is open to withdraw or update.

### 4.3 `finish_round` per session

`finish_round(sessionId, summary?, questions?, feedbackUntil?)` ends **that session's** round:
`finishRound(db, ownerId, sessionId, round)` counts the session's outfits waiting and wanted options
of its open needs in (its previous round's end, now], inserts the round with `session_id`, summary
and questions, and moves the token's feedback cursor as now. `questions` (at most 3): "What you
need the owner to tell you before the next round; shown on the session's card. They answer through
Ask your agent." Two sessions finish independently; the owner lock still orders them.

### 4.4 Reads

- **`list_sessions`** (read): the owner's sessions, open first, then past by `decided_at` desc,
  at most 20 with a `before` cursor; `state?` filters. Each: id, title, brief, state, agent label,
  `createdAt`, `decidedAt`, `requestId`, the latest round (`finishedAt`, `summary`, `questions`),
  and counts (needs open, still looking, ready to buy, outfits waiting, decided). The description
  says what each state means to the agent: `done`, the owner decided all of it (the feedback says
  how); `set_aside`, the owner turned the whole session down (its items are set aside `not_now`,
  never again, decision 4).
- **`list_suggestions(sessionId?)`**: every need and outfit gains `sessionId`; with the argument,
  only that session's (`readInbox` with a session filter, the same statement).
- **`get_suggestion_feedback(sessionId?)`**: every item gains `sessionId`; with the argument, only
  that session's decisions, purchases and wears. **The cursor stays per token and global**: a
  scoped answer carries no `until` (`until: null`, the description says so), so it can never move
  the cursor past another session's feedback. `finish_round`'s `feedbackUntil` is the `until` of an
  unscoped read (section 12, Q4).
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

## 5. The quiet close, per session (PR A)

`quietRounds` finds **(owner, session)** pairs instead of owners: the writes CTE takes the session
(an outfit's own `session_id`; a pick's through its group, a join to `option_group` on its primary
key), `newest` is `distinct on (owner_id, session_id)`, and the last round is the session's
(`agent_round_session_id_finished_at_index`). `closeQuietRounds` calls `finishRound` per pair, logs
each with its session id and notifies them in one batch. Still one statement across owners each
minute; the join adds a primary-key lookup per agent garment, household-sized (the read's own
comment already says so). `agent-round-close.spec.ts` gains two sessions of one owner closing
independently, and one closing while the other is mid-write.

## 6. The inbox (PR B)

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
  session as its subject, which is how the owner answers its open questions (section 12, Q5:
  this adds `session_id` to `agent_request`, a synced table).

## 10. Sync, export, API parity, authorization

- **Sync**: `styling_session` is not synced (2.1). `outfit` is: its feed shape and API resource gain
  `sessionId` (nullable). The feed carries the id only (a title is another table's), the client
  reads sessions online. `READ_COVERAGE` gains the new GETs as online only, "the wishlist's needs and
  the agent inbox" row extended.
- **Export**: the JSON bundle gains `stylingSessions` (columns minus owner and token, the
  `EXPORT_GROUP_COLUMNS` rule) and `optionGroups` gain `session_id`; the CSV's `option_group` column
  is unchanged. `wardrobe-export.spec.ts` fills them.
- **API** (`src/web/wishlist/api-routes.ts`, PR B): `GET /api/v1/styling-sessions` (open first, then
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
| `start_session` | 1 (lock folded) |
| `finish_round`, quiet close | unchanged |
| Today, Saved tab | unchanged (a scalar replaced, a join added) |
| `list_sessions` | 1, pinned in `mcp-statements.spec.ts` |

**Unit** (`ci-unit`): `src/wardrobe/styling-sessions.spec.ts`, every edge and refusal of 2.2;
`round-text.spec.ts`, the session card and push text.

**Integration** (`ci-db`):

- A, `mcp-sessions.spec.ts`: `start_session` (alreadyOpen by title, any case; the cap; an empty
  session not counted; `requestId` another's a 404); each write without `sessionId` (the message),
  with another owner's (404), a set-aside or done one (409), `suggest_garment` across sessions
  (409); a Set aside committed during `suggest_garment`'s fetch rolls the garment back; two
  sessions' `finish_round` each counting only their own rows; feedback and `list_suggestions`
  scoped, a scoped feedback's `until: null`; read-only `tools/list`. `agent-round-close.spec.ts` per
  session (section 5). `migrations.spec.ts` (drift, index names).
- B, `agent-inbox.spec.ts` extended: sections and order; the session page's paging; Set aside's rows
  at one instant, its Undo restoring exactly those (an earlier own `not_now` stays, a withdrawal
  stays); Done refused while waiting and Set aside refused with nothing waiting; the past list;
  every statement count above; the warm list; the export; a grantee's read with no forms; the API
  twins and `api-statements.spec.ts`; the NOT NULL migration's assumption (proved by hand).
- C, `agent-round.spec.ts` (Today's rows per session, the push's title, body and URL);
  `agent-requests.spec.ts` (a request's page lists its session); Outfits' badge and `?session=`
  (lenient).

**Browser** (`ci-e2e`, 390 px, held by its time budget): one scenario, two sessions open, Set aside
one, the toast's Undo brings it back (what only a browser shows: the toast, the PostForm swap and
the two sections' layout); Today's height budget with three session rows.

## 12. Open questions (with recommendations)

1. **Lone suggestions** (a pick with no need: legacy only, no tool makes one). [Leave them outside
   sessions, in Your wishlist with their "From the agent" badge, as today. If phase 3's singles are
   built, they add `garment.session_id` then, with its sync-table cost.]
2. **`MAX_OPEN_SESSIONS`**. [5, empty sessions not counted: enough for two agents with two pieces
   of work each plus Earlier suggestions, and it bounds the inbox to 15 need cards.]
3. **Done with something waiting.** [Refused: Done is offered only once nothing waits, Set aside
   only while something does (2.2), so the two never compete and the agent can read a verdict.
   Chosen-unbought needs do not block Done; they stay in Ready to buy.]
4. **A feedback cursor per session.** [Not now: the cursor stays per token, and a scoped read
   answers no `until`, so nothing is lost. A per-(token, session) cursor is a table of its own, worth
   it only if agents work one session per conversation in practice.]
5. **A session as a request subject** (answering its open questions). [Yes, in C: it is the only
   way the owner answers a question without leaving the app. It adds `agent_request.session_id`
   (FK no action), the subject check and the feed shape's `sessionId`; a new nullable field moves
   no `FEED_COVERAGE` bit.]
6. **Set aside's reason.** [The owner's `not_now`, so each item is never-again like any Not for me
   (decision 4), and the agent reads the session's state for the bulk verdict. Not a new app
   reason: that would need every never-again reader to learn it.]
7. **Which agent tokens may write into a session.** [Any of the owner's agent tokens, as #1358 lets
   any of them withdraw: the session is the owner's, the token is provenance. `start_session`'s
   token names the session's agent; each need, pick and outfit keeps its own.]
8. **Renaming a session** (an `update_session` tool). [No: a title that never changes keeps cached
   badges true. The brief and the questions carry what changes.]

## 13. Risks

- **Agents that ignore sessions**: the refusal text names the fix, and `INSTRUCTIONS` change in the
  same PR, so a stale prompt fails loudly at its first write, not silently into a bucket.
- **The name guard across sessions** can make a new session collide with Earlier suggestions' 26
  needs. The 409 names the session, and #1358's withdrawal frees the name; the owner's Set aside of
  Earlier suggestions does not (decision 4), which is intended.
- **Rollback** is safe only because NOT NULL waits for B (section 3).
- **The outfit backfill moves revisions**: every device resyncs its agent outfits once. Intended.
- **The quiet close's join** grows its minutely read by a primary-key lookup per agent garment.
  Household-sized; the read's comment already says it is not a pattern for unbounded tables.
- **Today's height budget**: three rows may exceed the publisher's height check; `make ci-e2e` runs
  before merge (the 2026-11-27 lesson).

## 14. Implementation

| # | PR | Size | Depends on |
| --- | --- | --- | --- |
| A | Schema, migration 0079, `start_session`, the session id on every write, rounds and the quiet close per session, scoped reads, `list_sessions` | L | #1358 merged |
| B | NOT NULL migration, the session machine and `transitionSession` (`decideMany`, batch reactions), the inbox, session page, actions, past list, API, warm list, export | L | A deployed |
| C | Today's session card and push, Outfits' badge and `?session=`, the request links and the session subject | M | B |

**Acceptance criteria:**

- **A**
  - `styling_session` and the columns of 2.3 and 2.4, every FK indexed; 0079 with the Earlier
    backfill (the outfit's under the lock mark), aborting on a null or a cross-owner row; proved on
    a copy of production's rows in the PR.
  - `start_session` with its cap, title idempotency and `requestId`; `MCP_WRITES` line.
  - `sessionId` required on the four writes with the zod message; the 404 and 409 refusals as
    `refusal.session.*` strings; each write's open check in its own statement under the lock.
  - `finishRound` and `quietRounds` per session; `finish_round` takes `questions`.
  - `list_sessions`; `list_suggestions` and `get_suggestion_feedback` scoped, each item carrying
    `sessionId`; a scoped feedback answers `until: null`.
  - `INSTRUCTIONS`, `tools.md`, `suggestions.md` (the model, rounds, the quiet close) and README's
    "Styling with an agent" updated; a decisions.md entry for the round-extends choice.
  - The A specs of section 11; `mcp-statements.spec.ts` pins.
- **B**
  - The NOT NULL migration with its null filing.
  - `src/wardrobe/styling-sessions.ts` and its spec; `transitionSession` over `decideMany` and the
    batched reaction writer, `decide` and `reactToOutfit` now their one-item case; three
    statements for any count.
  - The inbox of 6.1 (still 2 statements), the session page, the actions with the toast's Undo, the
    past list; desktop's side-by-side sections.
  - The API routes, `PAGE_WRITES`, `READ_COVERAGE`, `openapi.json`; the warm list; the export.
  - Authorization matrix rows; the B specs; the 390 px scenario; `make ci-e2e` before merge.
  - An area-doc section (`suggestions.md`, Sessions) and the machine's header table.
- **C**
  - `sessionRoundsSql` on Today (a scalar replaced, the count unchanged) and the push text and URL.
  - The badge and `?session=` on Outfits; bare `/outfits` byte-stable.
  - `start_session`'s request shown on the request's page; the session subject on `agent_request`
    (if Q5 is accepted) with the feed shape and `api-changes.spec.ts`.
  - Today's height budget with three rows; Today's and Requests' area docs.
