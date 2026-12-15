# Reviewing a session: the agent's proposals in one place (#1390)

Status: approved 2026-12-15 (section 11: the owner left every decision to the recommendation).
It follows a UX audit of the same day and revisits three decisions of
`docs/plans/2026-11-30-styling-sessions.md` (section 11, decisions 1 to 3).

## 1. Evidence

Read from production through MCP (`list_sessions`, `list_suggestions`), and from a local copy at
1440 px and 390 px filled through the app's own agent tools to the same volume. The demo persona
seeds no agent data at all, so no spec or screenshot had ever shown this loop at real size.

- The open session holds 12 needs, about 27 options, 15 outfits and 3 questions, all waiting since
  2026-12-03. None is decided.
- "Earlier suggestions" holds 22 outfits still `proposed`, most with pieces already set aside.
  They predate the withdrawal cascade (#1387), which runs only at withdrawal time and backfilled
  nothing (`drizzle/0082`).
- Every suggested top reads "Unlocks 18", every bottom, shoe, jacket and accessory "Unlocks 0". The
  count judges one option against closet garments only (`goesWithManyInputsSql`), and the
  generator's templates need a top, a bottom and footwear, so a closet without tops gives a
  suggested bottom nothing to pair with. The inbox sorts needs by this number.
- At that volume the session page is about 5.6 phone screens and the Outfits tab about 13, the
  agent's cards above the owner's own outfits.

## 2. What is wrong

The screens follow the tables (session, need, option; outfits apart). The owner's decision runs the
other way: does this outfit work, so which pieces do I buy.

1. **One proposal, two places.** Needs and options are under Wardrobe, Wishlist (the fourth tab);
   the outfits that argue for them are under Outfits, Saved. A session shows its outfits as a
   count.
2. **The reasoning is read and not shown.** `pickJson` carries each option's name, brand, note and
   rank to the inbox and the session page; `GroupCard` renders the photo and the price. The rank is
   rendered nowhere. The size to buy is stored (`garment.size`) and shown on none of the three
   review pages. On the need page the note is clamped to two lines.
3. **Deciding is a round trip per need.** Each need is its own page (C) and a decision returns to
   where the owner came from. Twelve needs are twelve trips, with no count of what is left.
4. **Questions have no answer.** They sit in a closed `<details>`; the answer is a free-form "Ask
   your agent" request about the session, which nothing ties to a question. The Ask button repeats
   on every need card.
5. **Feedback is awkward.** Not for me shows the note box before the reasons, and a reason submits.
   Its toast has no Undo (`?decided=dismiss` names no pick). The most prominent button on a session
   sets the whole session aside. After setting a need aside the page offers only Undo.
6. **An outfit cannot be answered usefully.** Love marks the outfit and chooses none of its pieces
   ("Choose the pieces" links to the first piece's page). "Change this" has a state in the machine
   (`look-reaction.ts`) and no route or control.
7. **Outfits that cannot be worn as proposed still wait.** `agentOutfitWaiting` looks at no piece,
   so an outfit holding a set-aside piece counts as waiting on the owner, who can only edit it.
8. **Desktop is the phone page, wider.** Two sessions side by side at unequal heights leave half
   the page empty; thumbnails are 170 px; a fourth option wraps alone.
9. **Today's own job falls off the first screen**: with two session rows and three requests the
   day's outfit starts at about 850 px of 844. The height budget (`test/styling-sessions.spec.ts`)
   tests three session rows without the requests card.

## 3. Principles

- A session is reviewed in one place: its questions, its needs with their options, its outfits.
- What the agent wrote is shown in full where the decision is made.
- A decision leads to the next undecided thing, and the page says how much is left.
- Every decision's toast carries its Undo.
- One markup for phone and desktop; desktop gains a second column, never a second page.
- No new table and no new nav entry. One synced table gains two columns (section 6).

## 4. The review queue

### 4.1 The session page is the list

`GET /wardrobe/wishlist/sessions/:id`, top to bottom:

1. Title, agent, brief, and **progress**: "3 of 12 needs decided, 15 outfits to look at".
2. **Questions**, open, each with its answer field (section 6).
3. **Needs**, in the agent's order (creation, then rank), no longer by Unlocks. A row is one line of
   state and one of reasoning: the need's name and budget, its state (to decide, chosen, bought,
   set aside, still looking), the options' thumbs, and the agent's pick by name with the first
   line of its note. The row links to the need's page.
4. **Outfits** of the session (section 5).
5. Rounds, as now. The session's own move sits last: "Set aside the whole session" while it waits,
   Done as the primary once nothing does.

### 4.2 The need page is the detail, and leads on

`GET /wardrobe/wishlist/needs/:id` keeps C's comparison and changes this:

- Each option shows its note in full, **the agent's pick** marked on rank 1, the size to buy, and
  "in N of this session's outfits" with those outfits as thumbs (joined in memory from the
  session's outfits: `pieces[].id`).
- "Unlocks N" stays on the option, hidden when every option of the need reads the same or zero.
  Counting the session's other options as partners is left out: it changes what the number means
  and where C and the garment page agree (section 12).
- **A decision answers 303 to the session's next undecided need** (the session page once none is
  left), with the decision's toast and its Undo. `returnTo` still wins when a page sends one.
- Previous and next need links, and "4 of 12".

### 4.3 Desktop: list beside detail

From `lg` the need page shows the session's needs as a left column, the comparison on the right:
`PageShell`'s `index` layout (the settings pages' shape: a `<nav>` of links, one URL per page,
boosted navigation). The nav is the session page's needs list, so the phone and the desktop render
the same two components. No per-page `lg:` class is added (`make lg-check`). If `index` cannot hold
a row of this height, a `review` layout is added in `page-shell.tsx`, which the guard exempts.

### 4.4 The inbox is a list of sessions

`GET /wardrobe/wishlist`: Ready to buy, then one card per open session (title, agent, progress,
the latest summary, "N questions", one Review button), then Your wishlist, set aside, withdrawn,
Past sessions. Need cards leave the inbox for the session page, and with them the two-to-a-row
grid. The one-tap `×` on a still-looking need moves to the session page with a label.

## 5. Outfits belong to their session

- The session page lists its outfits: collage, name, note, what there is to buy, and Love, Change
  this, Not for me.
- **Love and choose its pieces**: on an outfit with pieces to buy, one write that loves it and
  chooses each piece's option whose need is still open (`decideMany` already takes any count). A
  piece whose need is decided otherwise is named and skipped. Plain Love stays.
- **Change this** is built: a note, the machine's `change` edge, a route with its API twin, and
  the agent hears it through `get_suggestion_feedback` as `revise` with the note.
- **Waiting means the owner can act.** `agentOutfitWaiting` leaves out an outfit holding a
  set-aside piece; it is listed apart as "Needs a replacement" (the agent's to fix, as
  `list_suggestions` already tells it) and leaves the counts and Today's card.
- **The 22 on production are deleted** (owner, 2026-12-15): every outfit of "Earlier suggestions"
  still `proposed`. They hold no reaction, so no feedback is lost. The PR reads how the sync
  triggers treat an outfit's delete before choosing between a migration and a one-off maintenance
  command under the owner's lock; either way the owner sees the rows before they go.
- The Outfits tab's "From <agent>" section becomes one line per session ("Winter office layers: 15
  outfits to look at") linking to the session, so the owner's outfits lead their own tab.

## 6. Questions are answered where they are asked

Each question of the latest round shows open with a field and Send. The answer is an agent request
whose subject is the session (today's path, and the outbox queues it offline), which now names
what it answers: `agent_request.answers_round_id` and `answers_question` (the question's position),
both null for any other request, by a check. The page shows a sent answer under its question
("Sent, waiting for your agent"); `list_agent_requests` gives the question's text with the subject.
`agent_request` is synced, so the feed's shape moves and every device re-syncs once; no client
exists yet (owner, 2026-11-27).

The per-need Ask buttons go: one Ask on the session page and one on the need page.

## 7. Feedback

- **Not for me**: the reasons first, as a choice; the note under them, optional; one Send. Two taps
  instead of one, and nothing is sent by a stray tap.
- **Undo in every decision toast**: the 303 carries the pick's or need's id, and the toast posts
  its `/undo`, as the session moves do.
- After a need is set aside the owner lands on the next need (4.2), never on a page with only Undo.
- "Set aside" stays the word for an option, a need and a session, each time with its noun.

## 8. Today

The session rows and the requests card become one block of one-line rows (at most three of each,
then "N more"), and the height budget is tested with three session rows and three requests
together: the first day row's top stays under 844 px.

## 9. Seed and tests

- The demo persona gains a session of production's shape (12 needs, options with rank, note and
  size, 15 outfits, 3 questions, one need chosen, one option set aside, one outfit needing a
  replacement) and two requests, written through the writers the MCP tools call (`insertSession`,
  `createOptionGroup`, `proposeOutfit`, the pick's and the request's): the seed has no SQL of its
  own. This lands first, so every later PR is judged on it.
- Integration: the next-undecided redirect, Love and choose, Change this, an answered question, the
  waiting rule, the statement counts (the session page reads its outfits: 2 becomes 3, or stays 2
  folded into `selectScalars`, decided when measured).
- Playwright at 390 px and 1440 px: a session reviewed start to finish, and Today's budget. The
  same walk in the standalone display mode, where the app bar's back arrow is the only way back.
- Each PR's screens are checked against the review checklist of
  `github.com/LeoStehlik/no-slop-ui` (MIT; used as a checklist, nothing copied): its product-fit,
  state and copy checks, not its visual defaults, which defer to an existing design system.

## 10. The rest of the audit

Outside the loop the app holds up. Filed as one batch once this plan is approved:

- The option page on a phone: the price and the decision under a full screen of photo and chips.
- Styling: every row opens centred on None (half a row empty on a phone, 400 px before each strip
  on desktop); Save looks live with nothing chosen.
- Requests: three states in one grey, no answer preview in the list, no Ask on the list.
- Calendar on a phone: 64 px collages; two unlabelled icons beside the name.
- Insights: the bar is share of wears, the figure share of closet; three lists of the same unworn
  garments; 5,800 px on a phone.
- The wardrobe's size filter mixes units in one list; Apply sits at the screen's edge.
- "Bought a different one": the banner naming the need is under nine fields.
- Copy: "1 garments", ISO dates and "MCP client" on Agent access, middle dots as separators.

Robustness, bounded to what shipped since the 2026-11-13 audit: #1389 (23 critical or high
advisories in production dependencies), #978 (the nightly Mobile Safari run fails, and the phone
PWA is the primary interface), the open review findings #1309, #1313 and #1362 to #1364, and a
review pass over sessions, requests and OAuth. Not judged by this audit: the error and signed-out
pages, tap-target sizes.

**The installed PWA is a surface of its own** (owner, 2026-12-15). A second pass ran the same data
in a Chromium app window (where `display-mode: standalone` really matches) at 390 px and 1280 px,
offline and back. It could not show a real iOS install (safe areas, where a `_blank` link opens),
real push, or a deploy between two builds. Nothing blocks a task; what holds: the arrow alone
walks option, need, session, inbox and Wardrobe back; cached pages render offline with their age;
a wear and an ask queue and replay; an update waits behind a Reload toast. To fix, in R7:

- The fixed offline banners cover the first 100 to 170 px under the app bar (Today's weather row
  and its own offline line).
- "Bought it" stays enabled offline and lands on "This page wasn't saved on this device".
- "This one" and the Not for me reasons are disabled offline with no reason beside them.
- Read from the code, not reproduced: nothing calls `registration.update()` and taps are boosted
  swaps, so an installed app left open checks for a new worker only on a relaunch or a native post.
- The manifest for a desktop install: no `display_override`, shortcuts without icons, icons of two
  sizes only (`screenshots` are left out on purpose, #4).
- Smaller: the offline fallback says "Updated 2 minutes ago" under "Offline"; "Send a test
  notification" shows while notifications are off; the desktop window stacks the OS title bar on
  the app's 64 px bar; Today's Review opens Outfits, two taps from the inbox (4.1 makes the
  session page its one target).

From R2 on, every PR's check (section 9) includes the app window at both widths.

**Dark mode is audited later** (owner, 2026-12-15), on the condition that colours stay easy to
swap. They are: the two `daisyui/theme` blocks in `views/assets/main.css` hold every colour, ESLint
refuses a hardcoded one in a view, and the only literals outside them are `theme-colors.ts` (the
manifest's and the browser bar's) and `files/photos.ts`. Nothing in this plan adds a literal.

## 11. Decided 2026-12-15

The owner: "use your best judgement on all of them". Each recommendation stands as decided.

1. **Outfits are reviewed in their session, and the Outfits tab shows a line per session.**
   Reverses 2026-11-30's decision 2 ("outfits stay under Outfits"). Decided: yes.
2. **The inbox drops the two-sessions-side-by-side grid** for a list of session cards, and desktop
   gets list beside detail instead. Reverses 2026-11-30's 6.1 ("two sessions compare side by
   side, which is the owner's ask"). Decided: yes.
3. **One bulk move now: Love and choose its pieces.** 2026-11-30's decision 1 deferred bulk moves
   "if deciding item by item proves slow". Decided: yes; "Take every pick of the agent" waits.
4. **Questions get two columns on `agent_request`** (section 6) rather than an answer quoted into
   a free-text request. Decided: yes.
5. **No sixth nav entry**: the agent's work stays under Wardrobe, Wishlist, reached from Today.
   Decided: yes for now, judged again once the queue is in use.
6. **Robustness stays bounded** (section 10), no second full audit. Decided: yes.

## 12. Not in this plan

A native client (these are view changes over the same domain functions and `/api/v1`; every new
write gets its API twin, #191). Unlocks counted with the session's other options. A batch Undo.
A dark-mode review (section 10).

## 13. Implementation

Each lands and deploys before the next, checked at 390 px and 1440 px on the seeded session.

| PR  | What                                                                                                                                         | Schema                     |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| R1  | The demo persona's session and requests (9)                                                                                                  | none                       |
| R2  | The review queue: session page as the list, the need page's reasoning, pick, size, next undecided, progress, the `index` layout (4.1 to 4.3) | none                       |
| R3  | Feedback: Not for me, Undo in every toast (7)                                                                                                | none                       |
| R4  | Outfits in the session, Love and choose, Change this, the waiting rule, the 22 (5)                                                           | deletes the 22             |
| R5  | Questions answered in place (6)                                                                                                              | `agent_request`, 2 columns |
| R6  | The inbox as a list of sessions, the Outfits tab's line, Today's block (4.4, 8)                                                              | none                       |
| R7  | The rest of the audit (10), batched by area                                                                                                  | none                       |
| R8  | Robustness (10): #1389 first                                                                                                                 | none                       |
