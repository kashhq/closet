# User stories

What Closet promises each person who uses it, one story a row, each tied to the test that proves it (#1513). Read on demand (not auto-loaded): an area doc holds invariants, not stories (`docs/conventions.md#what-an-area-doc-holds`).

**Count: 290 stories, 285 proven, 5 with no test.**

- **Area** is a name from the root `AGENTS.md` area index, where the behaviour's doc lives.
- **Spec** and **Test** name the narrowest existing test that shows the story: an integration spec (`test/integration/`) for behaviour, a Playwright spec (`test/`) for what only a browser shows (offline, the service worker, swipes, layout at 390 px). **Test** is that test's title, whole or its first clause up to a `;`, copied exactly (a title never holds a `|` or a backtick). A story nothing proves says `none` in both cells: it is a promise without a test, listed so it is seen.
- `make docs-check` (`ci-quick`) holds every row to the tree (`scripts/ci/docs_rules.sh`): the spec exists, a live test call (`it(` or `test(`, never `.skip` or `.fixme`) opens with the title, the area is in the index, and the count above matches the rows. Renaming or deleting a test that proves a story fails it, naming the row; move the proof to the test that now shows it, or write `none`.
- A new feature adds its stories here in the same change; a story is what a person would name, not one row per test.

## The owner, on the installed phone app

| Story | Area | Spec | Test |
| --- | --- | --- | --- |
| I create the first account and land on Today, signed in | Auth | `test/integration/auth.spec.ts` | `register sets an httpOnly session cookie and lands on Today` |
| I sign in with my password, and only the right password opens a session | Auth | `test/integration/auth.spec.ts` | `login issues a session only for the right password` |
| After signing in I land back on the page that sent me to sign in | Auth | `test/integration/auth.spec.ts` | `a bounced navigation returns to its page after sign-in` |
| I sign out from Profile | Auth | `test/integration/app-shell.spec.ts` | `the sign-out form signs out, and the old GET still only asks` |
| I change my password; this phone stays signed in and my other devices are signed out | Auth | `test/integration/account.spec.ts` | `changes the hash, keeps this session signed in and ends every other session` |
| I change my email after giving my current password | Auth | `test/integration/account.spec.ts` | `POST /auth/update-email changes the row; only the new address logs in` |
| I set my name, and whoever I share with sees it instead of my email | Auth | `test/integration/display-name.spec.ts` | `a set name titles the shared wardrobe everywhere, with no email on public pages` |
| I sign out everywhere: other sessions, devices and their notifications end, my agents keep working | Auth | `test/integration/session-revocation.spec.ts` | `ends the other session, its device token and its pushes; this session continues; agent tokens stay` |
| I see the devices signed in to my account, by name and last use, and sign one out | Auth | `test/integration/access-tokens.spec.ts` | `Profile › Devices lists the user’s own by name and last use, never the token` |
| I delete my account and every garment and photo of mine goes with it | Auth | `test/integration/user-delete.spec.ts` | `removes the user, their garments, their File rows and every stored variant` |
| I sign in through the household's identity provider | SSO | `test/integration/sso.spec.ts` | `signs a linked identity in to its account, with PKCE, a nonce and a path-scoped transaction cookie` |
| I link my account to the identity provider from Profile, after giving my password | SSO | `test/integration/sso.spec.ts` | `links a fresh sign-in, once: the account then has its one identity at the issuer` |
| When my 30-day session runs out, SSO signs me back in to the page I was on, caches kept | SSO | `test/integration/sso.spec.ts` | `opened by SSO, goes back to SSO for the page it was on, keeping its caches` |
| My phone keeps its notifications when my session runs out | SSO | `test/pwa.spec.ts` | `a session that ran out signs in once, keeping notifications and offline copies` |
| When someone else signs in on my phone, none of my photos is served to them, offline included | PWA and the service worker | `test/image-cache-privacy.spec.ts` | `after signing out and in as another account, none of the first one’s photos is served, offline included` |
| An empty closet greets me with one thing to do | Today | `test/integration/first-run.spec.ts` | `greets an empty closet with one primary action and no plan` |
| I add a garment from a photo and its background is removed | Wardrobe | `test/integration/add-from-photo.spec.ts` | `claims the photo: the garment and its file row commit together, the cutout queued and made` |
| I take the photo with the camera, and saving lands on the garment with its cutout under way | Wardrobe | `test/add-from-photo.spec.ts` | `the camera row takes a photo, the form opens with it, and saving lands on the garment with its cutout under way` |
| A photo's location and other EXIF data are stripped before it is stored | Images | `test/integration/add-from-photo.spec.ts` | `strips the EXIF (location, names) and keeps the photo upright` |
| An iPhone HEIC photo is taken like any other | Images | `test/integration/selfies.spec.ts` | `takes a HEIC from an iPhone through the same pipeline` |
| Tapping Save again after a lost answer opens the garment I saved, not a second one | Wardrobe | `test/integration/add-from-photo.spec.ts` | `answers the same post sent again with the garment the first one saved, writing nothing` |
| I pick many photos at once and step through them as drafts | Wardrobe | `test/integration/draft-batch.spec.ts` | `turns fifteen photos into fifteen drafts, evicts none, and steps through every one to select mode` |
| The cutout appears by itself once it is made | Background removal | `test/integration/cutout-upload.spec.ts` | `swaps the cutout in once the queue has made it, and stops polling` |
| A failed cutout offers Try again | Background removal | `test/integration/cutout-upload.spec.ts` | `shows a failed cutout with a native-post "Try again" that requeues it` |
| I touch up a cutout by hand | Background removal | `test/integration/mask-edit.spec.ts` | `replaces the cutout, rewrites the thumb and bumps the version` |
| I zoom into my cutout by pinch or by button to touch up a fine edge, and the pinch leaves no mark | Background removal | `test/mask-editor.spec.ts` | `a pinch zooms the cutout under a sheet that stays put, and paints nothing` |
| I have the background removed again, replacing a spoiled cutout | Background removal | `test/integration/cutout-redo.spec.ts` | `redoes a touched-up cutout under a new version and deletes the old files` |
| A save of my touched-up cutout that fails keeps the editor and my strokes | Background removal | `test/mask-editor.spec.ts` | `a save with no connection keeps the editor and its strokes, and the next one lands` |
| I turn a photo a quarter turn | Images | `test/integration/photo-rotate.spec.ts` | `replaces the photo with a turned copy, queues its cutout and leaves no orphan` |
| I open a photo full screen, the cutout then the original | Images | `test/integration/photo-viewer.spec.ts` | `opens the garment page photo on a set of the cutout then its original` |
| I edit a garment's details | Wardrobe | `test/integration/garment-edit.spec.ts` | `writes every field and redirects to the garment` |
| I save a garment's form and keep what my agent changed meanwhile | Wardrobe | `test/integration/garment-form-merge.spec.ts` | `keeps the agent's changes beside the person's; the same field is the form's` |
| I copy a garment, photo included | Wardrobe | `test/integration/garment-edit.spec.ts` | `POST creates the requester’s own garment with a copied photo set` |
| I archive a garment and restore it | Wardrobe | `test/integration/garment-edit.spec.ts` | `archives, restores, and the list follows` |
| The garment page leads with its facts, its wears and what I can do | Wardrobe | `test/integration/garment-page.spec.ts` | `leads with the facts line, then the wear line and the primary actions` |
| I search my wardrobe by keyword, in any case | Wardrobe | `test/integration/garment-edit.spec.ts` | `keyword search ignores case` |
| I filter the wardrobe by category, then by its types | Wardrobe | `test/integration/wardrobe.spec.ts` | `renders the type chips before any category is applied, revealed by the chosen category` |
| I sort my closet by what I have not worn lately, within any filter | Wardrobe | `test/integration/wardrobe-grid.spec.ts` | `orders by the last wear or purchase, every garment once across pages of ties` |
| I select many garments and set a property on them all | Wardrobe | `test/integration/garment-bulk.spec.ts` | `sets the property where the role has it and skips the rest` |
| I select garments and archive them | Wardrobe | `test/integration/select-mode.spec.ts` | `archives the selection, which leaves the grid, and comes back with nothing checked` |
| Archiving a selection asks first, and Undo brings it back | Wardrobe | `test/integration/select-mode.spec.ts` | `Undo on the archive toast restores what was archived, and no more` |
| I select archived garments and restore them together | Wardrobe | `test/integration/select-mode.spec.ts` | `Restore with Select all brings back the filter’s archived and counts the rest` |
| I select garments and add them to a capsule | Capsules | `test/integration/select-mode.spec.ts` | `adds the selection to a capsule in one write, keeping it selected` |
| I merge a duplicate into the garment I keep, losing no wear or outfit | Wardrobe | `test/integration/garment-merge.spec.ts` | `moves every reference, fills only the kept garment’s blanks, deletes the duplicate and logs once` |
| I fill in missing details one garment at a time | Wardrobe | `test/integration/garment-tagging.spec.ts` | `shows the newest garment that needs details first, as a full page` |
| A garment's type fills in its usual properties for me | The garment model | `test/integration/garment-tagging.spec.ts` | `fills a type’s presets into what is unset, and saves at once` |
| I record a garment's care label and see it on its page | Wardrobe | `test/integration/garment-care.spec.ts` | `shows the label and the care notes on the garment page` |
| I log a repair and its cost counts in the cost per wear | Wardrobe | `test/integration/repair-cost.spec.ts` | `sees the repairs in the garment page’s cost per wear` |
| I record what I paid and the product link | Wardrobe | `test/integration/garment-product.spec.ts` | `stores the link and the price paid with two decimals, in the household currency` |
| Adding a garment shows the ones I already own that look the same | Wardrobe | `test/integration/lookalikes.spec.ts` | `lists the closet garments of the same kind and colours, never archived or wishlist ones` |
| My agent is told when what it saved has the same product link as something already there | Wardrobe | `test/integration/mcp-create-garment.spec.ts` | `names the wishlist item and the closet garment with that link, whatever tracks it` |
| I paste or share a shop link and the form fills itself, photos to choose from | Link import | `test/integration/link-import.spec.ts` | `with JSON-LD prefills the form and offers its photos, writing nothing` |
| Adding a link I already have says so, and offers "Bought it" for my wishlist item | Link import | `test/integration/link-import.spec.ts` | `names a wishlist item with the same product link and offers "Bought it"` |
| I import a product on sale and both its sale and regular price are kept | Link import | `test/integration/api-photos.spec.ts` | `keeps a sale page's regular price only with the page's own price` |
| My forwarded order emails list what I bought, to add to the closet | Wardrobe | `test/integration/order-mail.spec.ts` | `lists the pending items, linked from the Wardrobe menu, for the order account owner` |
| An order for something on my wishlist offers "Bought it" with the order's day and price | Wardrobe | `test/integration/order-mail.spec.ts` | `buys the wishlist item and marks the order added, once` |
| I export my wardrobe as CSV or JSON | Wardrobe | `test/integration/wardrobe-export.spec.ts` | `round-trips every garment field through the CSV, formulas defused` |
| I keep a wishlist with prices, links and what each item replaces, and mark one bought | Wishlist | `test/integration/wishlist.spec.ts` | `lists the items with price, product link and what they replace, and "Bought it"` |
| I record a piece I still look for, with no link or photo, and set what I would pay | Wishlist | `test/integration/looking-for.spec.ts` | `is saved with its category alone, in its own group of the Wishlist` |
| I style with a piece I still look for, marked as such in the outfit | Wishlist | `test/integration/looking-for.spec.ts` | `is on its page and in an outfit, with its category’s outline and no "To buy"` |
| I buy one of the options for a piece I look for, and it takes the piece's place in my outfits and capsules | Wishlist | `test/integration/looking-for-options.spec.ts` | `swaps it into every outfit and capsule, in place, in one revision` |
| I return what I bought, and I am looking for the piece again | Wishlist | `test/integration/looking-for-options.spec.ts` | `returned: the piece is wanted again, the outfit keeps the returned garment` |
| I look again for a piece marked found when the garment I picked was the wrong one | Wishlist | `test/integration/looking-for-options.spec.ts` | `the wrong garment picked: reached from the Wishlist, it is wanted again and no outfit moves back` |
| I see a piece's options on its page, and which piece a need is for | Wishlist | `test/integration/looking-for-options.spec.ts` | `the piece shows its options and leads to its need, which names it` |
| A wishlist item cannot be worn, washed or lent | Wishlist | `test/integration/wishlist.spec.ts` | `cannot be worn, washed or lent (409), nor washed from /laundry` |
| I see how many outfits a wishlist item makes with my closet | Wishlist | `test/integration/goes-with.spec.ts` | `counts the outfits it makes with the whole closet, and shows the best few` |
| I set my style profile: styles, budget, palette | Style profile | `test/integration/style-profile.spec.ts` | `starts empty, saves every part, and shows it again` |
| I set outfit rules and read them back as sentences | Style profile | `test/integration/style-profile.spec.ts` | `adds rules by property, type and garment, and lists them as sentences` |
| I keep my size for each brand | Sizes | `test/integration/sizes.spec.ts` | `adds a brand, its spelling tidied and its size normalized like a garment’s` |
| I keep my measurements in the unit I use | Sizes | `test/integration/sizes.spec.ts` | `stores lengths in cm, typed and shown in the unit` |
| I go from a capsule to the styling sessions building it, and back | Capsules | `test/integration/mcp-sessions.spec.ts` | `lists on the capsule the sessions that hold something, keeps the link through Set aside and Undo, and loses it with the capsule` |
| I buy an option of a session that builds a capsule, and it joins the capsule | Capsules | `test/integration/capsule-to-buy.spec.ts` | `a bought option joins, not a chosen one, and the feed resends the capsule` |
| My agent checks a capsule it builds for gaps against the capsule, not the whole closet | Capsules | `test/integration/capsule-to-buy.spec.ts` | `judges targets, extras and situations on the capsule alone` |
| A session that builds a capsule shows how much of it I own, what is left to buy and what is open | Capsules | `test/integration/capsule-to-buy.spec.ts` | `says on the session what is owned, to buy and still open` |
| I make a capsule | Capsules | `test/integration/capsules.spec.ts` | `creates a capsule from the form, trimmed, and says so once` |
| Deleting a capsule keeps its garments | Capsules | `test/integration/capsules.spec.ts` | `deletes it with its membership, never its garments` |
| I mark an outfit worn and each of its garments gets the wear | Wears and washes | `test/integration/wears.spec.ts` | `snapshots the outfit’s garments when the entry is marked worn; an outfit edit never changes them` |
| A worn day keeps showing what was worn after I edit the outfit | Calendar | `test/integration/api-calendar.spec.ts` | `keeps its garments when the outfit is edited; a planned day and an undone one follow the outfit` |
| I tap Wore today on a garment, and can undo it | Wears and washes | `test/integration/garment-page.spec.ts` | `Wore today and its undo: the write, then the wear line it answers` |
| I add a day I forgot to log, and the garment’s count and cost per wear follow | Wears and washes | `test/integration/wears.spec.ts` | `adds forgotten days; the count, last worn, cost per wear and wash state follow` |
| I remove a wear logged by mistake, and the day’s calendar wear stays | Wears and washes | `test/integration/wears.spec.ts` | `shows a day with an entry and its own wear once, and removes only the latter` |
| I take back Mark washed or Washed from its toast | Wears and washes | `test/integration/wash-undo.spec.ts` | `puts back each garment’s own earlier wash from the laundry toast, and keeps a wear logged since` |
| I mark worn, wash, log a wear alone and do the laundry, in the browser | Wears and washes | `test/wears.spec.ts` | `mark an outfit worn, wash it, log a wear alone, and do the laundry` |
| I lend a garment with a note and bring it back | Wears and washes | `test/integration/wears.spec.ts` | `lends a garment with a note, takes it off the available list, and brings it back` |
| A planned outfit warns me of a piece lent, archived or in the wash | Calendar | `test/integration/planned-marks.spec.ts` | `marks Today's planned cards: lent, archived and the wash` |
| I see what is worn lately, by 30, 90 and 365 days | Insights | `test/integration/insights.spec.ts` | `worn lately: garments worn in the last 30, 90 and 365 days` |
| I see each garment's cost per wear | Insights | `test/integration/insights.spec.ts` | `cost per wear: price × copies over wear days; no price left out; not worn yet never divided` |
| I read my year in clothes | Insights | `test/integration/recap.spec.ts` | `counts the year’s wears and pieces: January 1 in, the wishlist and other users out` |
| I see my week on the calendar, Sunday to Saturday | Calendar | `test/integration/calendar.spec.ts` | `renders the Sunday-to-Saturday week containing ?week= as seven day columns` |
| I see the month, each day linking to its week | Calendar | `test/integration/calendar.spec.ts` | `lays the month out Sunday to Saturday, each day linking to its block in its week` |
| The calendar opens on the household's today, not UTC's | Calendar | `test/integration/today.spec.ts` | `/calendar opens today's week, highlights today and offers today's pill` |
| I plan an outfit for a day and an occasion | Calendar | `test/integration/occasions.spec.ts` | `plans the outfit for the posted occasion, and all day without one` |
| A plan that keeps another occasion says so | Calendar | `test/integration/occasions.spec.ts` | `says which occasion it kept when asked for another, and keeps it`  |
| I move a planned outfit to another day or occasion | Calendar | `test/integration/replace-entry.spec.ts` | `takes the entry to another day, occasion or both, keeping its id and outfit` |
| I plan an outfit from its page and land on that week | Calendar | `test/calendar.spec.ts` | `the outfit page plans the outfit from its sheet and lands on that week` |
| I build an outfit and save it | Outfits | `test/integration/outfits.spec.ts` | `stores one slot per row, in order, empty rows included` |
| An outfit's page shows its garments and notes, to edit or delete | Outfits | `test/integration/outfits.spec.ts` | `shows an outfit with its garments, notes and edit/delete actions` |
| My saved outfits say how often each was worn and when it is next planned | Outfits | `test/integration/saved-outfits.spec.ts` | `says how often each outfit was worn and when it is next planned` |
| I search my saved outfits by their name, notes or garments | Outfits | `test/integration/outfit-search.spec.ts` | `finds an outfit by words matching two of its garments` |
| I search my saved outfits while planning a day or packing a trip | Outfits | `test/integration/outfit-search.spec.ts` | `narrows both by a garment, among the owner’s outfits alone` |
| An outfit still missing a piece to buy cannot be planned | Outfits | `test/integration/incomplete-outfits.spec.ts` | `a save planned on a day is refused whole, nothing written` |
| I style an outfit row by row: swipe, lock, shuffle, save | Styling | `test/styling.spec.ts` | `style an outfit: swipe, tap, lock, shuffle and save through the sheet` |
| I change a planned outfit for that day only, and the saved one stays | Styling | `test/styling.spec.ts` | `style an outfit: swipe, tap, lock, shuffle and save through the sheet` |
| I save a changed outfit as a new one | Styling | `test/integration/styling.spec.ts` | `"Save as a new outfit" leaves it alone and makes another, named for its garments` |
| Styling tells me which of my outfit rules the locked rows break | Styling | `test/integration/styling.spec.ts` | `names the outfit rule the locked rows break` |
| Styling can lead each row with my agent's picks | Styling | `test/integration/styling-picks.spec.ts` | `lead each role with its picks, badged, a need’s options side by side in rank, then the lone and own ones` |
| A row scrolls through the whole wardrobe, loading more as I go | Snap strip | `test/integration/styling.spec.ts` | `windows a deep garment with a page either side, and loads the newer garments on demand` |
| The gallery draws outfit ideas from what is available | Outfit gallery | `test/integration/gallery.spec.ts` | `draws only available closet garments of the drawn roles, and every combination once` |
| I save an inspiration look from a photo | Inspiration | `test/integration/inspiration.spec.ts` | `saves an upload as a look with a private photo and no cutout, listed newest first` |
| I save a look from a page I share into the app | Inspiration | `test/integration/inspiration.spec.ts` | `saves a shared photo with its link and title, and refuses a link that is not http(s)` |
| I share several photos into the app and each becomes a draft in my closet | Inspiration | `test/add-from-photo.spec.ts` | `several shared photos are added to the closet as drafts, and Cancel drops every one` |
| I add a garment from a photo I share into the app | Inspiration | `test/integration/inspiration.spec.ts` | `takes the confirmation form at the add-photo route: one pending photo, the link and title ignored` |
| I take an outfit selfie, and the day is marked worn | Outfit selfies | `test/integration/selfies.spec.ts` | `stores a selfie with its background, no cutout queued, and marks the entry worn with its wears` |
| My selfies are only ever served to me | Outfit selfies | `test/integration/selfies.spec.ts` | `serves a selfie to its owner only, privately cached; never on the public /file routes` |
| I make a trip and see it under the calendar's Trips | Trips | `test/integration/trips.spec.ts` | `creates a trip and lists it under the Calendar’s Trips tab` |
| I plan outfits for a trip's days | Trips | `test/integration/trips.spec.ts` | `adds a saved outfit for a day and an occasion, once` |
| A trip I move to other dates keeps each outfit on its day of the trip | Trips | `test/integration/trips.spec.ts` | `keeps each outfit on its day of the trip` |
| I move a trip’s outfit to another day or occasion, keeping what I packed | Trips | `test/integration/trips.spec.ts` | `moves it between days and any day, every packed tick kept` |
| I mark a trip's outfit worn for its day, also after the trip | Trips | `test/integration/trips.spec.ts` | `marks only the day tapped of an outfit on several, once` |
| A trip lists what to pack, and my ticks are kept | Trips | `test/integration/trips.spec.ts` | `saves packed marks on change, answering the status line and the summary` |
| A trip warns me of a planned outfit that does not suit the destination's weather | Trips | `test/integration/trips.spec.ts` | `names them under their day, for their own hours, and in get_trip and the API` |
| I set my week's occasions once | Weekly auto-plan | `test/integration/week-plan.spec.ts` | `shows an empty week, saves it whole, and shows it again` |
| Plan my week fills the empty days of the next seven | Weekly auto-plan | `test/integration/week-plan.spec.ts` | `fills every empty slot of the next 7 days with an auto entry, once, and says what it planned` |
| A small closet keeps getting outfits: old one-offs come round again | Weekly auto-plan | `test/integration/repeats.spec.ts` | `still plans the week of a closet whose every outfit has been worn` |
| With nothing new left, Plan my week and Today bring my saved outfits back | Weekly auto-plan | `test/integration/repeats.spec.ts` | `plans the week from the saved outfits, and Undo keeps them` |
| Plan my week leaves the days I am away | Weekly auto-plan | `test/integration/week-plan.spec.ts` | `skips the days a trip covers, says so in the banner, and the week shows Away on each (#684)` |
| I set my place by searching for it | Weather | `test/integration/weather.spec.ts` | `answers places, rounded, and logs neither the query nor the user` |
| I see today's weather, fetched with a rounded location only | Weather | `test/integration/weather.spec.ts` | `shows today's weather, New York's today, fetched with the rounded location only` |
| Days past the forecast show the typical weather, labelled | Weather | `test/integration/climate-normals.spec.ts` | `shows the typical weather of days past the forecast, labelled, from the archive at the rounded location` |
| With nothing planned, Today offers three ideas to wear | Today | `test/integration/today-home.spec.ts` | `with nothing planned: an all-day row of three ideas to wear, Today lit in the dock` |
| Today shows what I planned, one row per occasion | Today | `test/integration/today-home.spec.ts` | `a run and a dinner planned: their rows, and still the all-day ideas first` |
| Today asks about yesterday's planned outfit I never marked worn | Today | `test/integration/today-home.spec.ts` | `asks about one entry; the tap wears yesterday, says so and can be undone` |
| Before a trip, Today says what is still to pack | Today | `test/integration/today-trip.spec.ts` | `says it from 3 days before, until everything is ticked` |
| The evening before a trip, the reminder says what is still to pack | Web Push | `test/integration/push-reminders.spec.ts` | `says what is left to pack the evening before a trip, once, worn or not` |
| On a trip, Today shows the outfit I packed for the day, ready to mark worn | Today | `test/integration/today-home.spec.ts` | `shows a dated work outfit in place of the ideas, and once, as worn, after "Wore it"` |
| On a trip, the reminders name what I packed, not clothes at home | Web Push | `test/integration/push-reminders.spec.ts` | `names a trip’s packed outfit, morning and evening, in place of an idea` |
| On a trip, Today and the reminder say the destination's weather and suggest only what I packed | Today | `test/integration/today-trip.spec.ts` | `says the destination’s weather and draws only packed garments, page 2 too` |
| I ask my agent for something from Today and see where it stands | Agent requests | `test/integration/agent-requests.spec.ts` | `shows Today and the pages where each request stands` |
| I withdraw an ask, and an agent answering after is refused | Agent requests | `test/integration/agent-requests.spec.ts` | `asks, reads it back, withdraws once; an agent answering after is refused` |
| I reply to my agent's answer from its request's page | Agent requests | `test/integration/agent-requests.spec.ts` | `is offered under an answer alone, lands on what it follows, and takes the field’s place` |
| I ask my agent about an outfit from its page | Agent requests | `test/integration/agent-requests.spec.ts` | `is asked from its page, linked to it, kept by a reply, and loses the subject with the outfit` |
| A reply made offline says so, and is sent when I am back online | Agent requests | `test/ask-agent.spec.ts` | `a reply to an answer queued offline says so, and links once synced` |
| My agent reads the earlier exchange when I reply to its answer | Agent requests | `test/integration/mcp-requests.spec.ts` | `reads the exchanges before it, oldest first, at most five` |
| Today tells me when no agent is connected to answer | Agent requests | `test/integration/agent-requests.spec.ts` | `Today says no agent is connected while an older request waits beyond the shown few` |
| I am notified when my agent answers an ask | Agent requests | `test/integration/request-answered-push.spec.ts` | `tells the devices taking the agent’s rounds, once: the token’s name, the question’s first line, never the answer` |
| An ask made offline is sent when I am back online | Agent requests | `test/ask-agent.spec.ts` | `an ask queued offline syncs on reconnect, and Today left open catches up` |
| Opening the app after hours away shows the current page, without losing what I had typed | PWA and the service worker | `test/ask-agent.spec.ts` | `an ask queued offline syncs on reconnect, and Today left open catches up` |
| An ask that could not be sent shows what I typed, to copy | Agent requests | `test/ask-agent.spec.ts` | `an ask that cannot be sent keeps its text readable and copyable` |
| The agent's needs to decide wait for me on Today | Today | `test/integration/today-home.spec.ts` | `shows the agent’s needs to decide as a card, in the same three statements, until none is left` |
| Each styling session is one card in the inbox, with its progress and Review | Wishlist | `test/integration/agent-inbox.spec.ts` | `gives a session one card with its progress and Review, and its page lists every need as a row` |
| I review a session on my phone, one need after another | Wishlist | `test/session-review.spec.ts` | `a phone reviews the session start to finish, one need after another` |
| I choose an option and the others are set aside, with Undo | Wishlist | `test/integration/suggestions.spec.ts` | `This one resolves the group and sets its other open picks aside at that instant` |
| I decline an option with a reason and a note, with Undo | Wishlist | `test/integration/suggestions.spec.ts` | `Not for me records the reason and note; Undo opens the pick again` |
| I mark a pick bought, or returned to reopen its need | Wishlist | `test/integration/suggestions.spec.ts` | `"Bought it" on a pick resolves its group and sets the others aside` |
| I restore what I marked returned, and it is mine again, its need settled | Wishlist | `test/integration/suggestions.spec.ts` | `settles its own need alone: one of the same name stays open` |
| I set a whole session aside, and Undo opens it again | Wishlist | `test/integration/agent-inbox.spec.ts` | `Set aside lands with a toast whose Undo, an htmx post, opens the session again` |
| I answer the agent's questions, offline too | Wishlist | `test/session-review.spec.ts` | `a phone answers one question, then another offline that syncs on reconnect` |
| A question I have not answered stays answerable after the agent's later rounds | Wishlist | `test/integration/agent-round-close.spec.ts` | `keeps the session’s questions answerable after rounds that ask none, until a newer round asks its own` |
| The agent's latest round waits on Today until I have decided | Wishlist | `test/integration/agent-round.spec.ts` | `shows the session’s latest round while it waits, in the same three statements, then the needs’ card once it is decided` |
| The agent's outfits come first in Outfits, and Save makes one mine | Outfits | `test/integration/agent-outfits.spec.ts` | `Save on a complete outfit makes it the owner’s at once` |
| I improve the agent's outfit in Styling, and saving it makes it mine | Outfits | `test/integration/agent-outfits.spec.ts` | `a garment swapped and saved: loved, on the Outfits tab, and the page says so` |
| I confirm the agent's housekeeping proposal: archive what I tick, keep the rest | Housekeeping proposals | `test/integration/housekeeping-proposals.spec.ts` | `confirms on the page: the ticked archived as the owner, the unticked kept, once` |
| I turn notifications on for this phone | Web Push | `test/integration/push.spec.ts` | `stores the subscription for the signed-in user` |
| My phone replaces its push subscription and my reminders go on | Web Push | `test/integration/push.spec.ts` | `keeps the device’s row and choices at the new endpoint and keys` |
| I choose a time for a morning outfit reminder | Web Push | `test/integration/push-reminders.spec.ts` | `starts off, and saves a time with its toggle; both are off by default` |
| The reminder comes at that time and opens Today | Web Push | `test/integration/push-reminders.spec.ts` | `sends the morning reminder at its minute, to the devices that chose it, opening Today` |
| I share a garment by public link and stop it | Sharing | `test/integration/share-page.spec.ts` | `a new garment has no public link until Share is tapped` |
| I share an outfit by public link and stop it | Sharing | `test/integration/share-page.spec.ts` | `an outfit starts unshared and is shared and stopped by its owner alone` |
| I open a public link that was stopped or deleted and it says it no longer works | Sharing | `test/integration/share-page.spec.ts` | `offers someone signed in the way home from a link that no longer works` |
| I end a household member's share, and their access goes | Sharing | `test/integration/share-lifecycle.spec.ts` | `by the grantor: the MANAGE grantee loses read and write access` |
| I lower a household member's edit access to view only | Sharing | `test/integration/share-lifecycle.spec.ts` | `by the grantor: the grantee still reads, but no edits, prices or notes, until a new edit link` |
| I make an agent token after giving my password, and see it once with the command to connect | MCP server | `test/integration/access-tokens.spec.ts` | `shows a new token once, with the command that connects Claude Code` |
| A token is read-only and my wardrobe only unless I ask for more | MCP server | `test/integration/access-tokens.spec.ts` | `is read-only with every wardrobe unless asked, stored as chosen, and shown on each token` |
| I revoke an agent token | MCP server | `test/integration/access-tokens.spec.ts` | `revokes a token of one’s own` |
| I connect an agent app from my phone by approving it | OAuth for /mcp | `test/integration/oauth-consent.spec.ts` | `renders the consent with the redirect host as headline, then 303s a hashed code` |
| Profile is a list of settings, each its own page | Layout | `test/integration/app-shell.spec.ts` | `is an index: a row per setting, each keeping its old anchor and opening its page (#728)` |
| The inbox reads at 390 px and at 1440 px | Layout | `test/styling-sessions.spec.ts` | `the inbox’s session cards at 390 and 1440 px` |
| Today's first planned row stays on the first screen of a phone | Layout | `test/styling-sessions.spec.ts` | `Today’s agent block with three session rows, a housekeeping line and three requests leaves the day’s first row on the first screen` |
| I install the app to my home screen from the browser's prompt | PWA and the service worker | none | none |
| The installed app has its name, icons and theme colour | PWA and the service worker | `test/integration/manifest.spec.ts` | `serves the web manifest from config` |
| Offline, pages open from the cache, or the offline page | PWA and the service worker | `test/pwa.spec.ts` | `navigations use the preload online and the cache or offline page offline` |
| Offline, forms are disabled with a reason; wears and washes queue and replay in order | PWA and the service worker | `test/offline-writes.spec.ts` | `offline: PostForms are guarded, and queued writes wait, save and stay ordered` |
| A queued Wore today counts on the day I tapped it, never twice | PWA and the service worker | `test/integration/queued-writes.spec.ts` | `applies a replayed Wore today on the tap’s day, twice as once, and its undo` |
| Wore it tapped on an older page never marks a different outfit worn | PWA and the service worker | `test/integration/queued-writes.spec.ts` | `never marks another outfit than the one the tap saw, 409 outfit-changed` |
| The app keeps next week, my garments and outfits ready for offline | PWA and the service worker | `test/integration/offline-warm.spec.ts` | `lists the next week, every closet garment and outfit, uncacheable and owned` |
| Today offline says what it cannot do | Today | `test/integration/today-home.spec.ts` | `says offline in the banner alone, with what Today cannot do` |
| A new version is offered, and applied only online | PWA and the service worker | `test/sw-update.spec.ts` | `offers a new build, reloads onto it only online, and keeps the older build's pages until refreshed` |
| After an update that changed only a style, my saved pages are renewed without downloading them again | PWA and the service worker | `test/sw-update.spec.ts` | `a build that changed one style renews every page and file without downloading it` |
| Today's outfit ideas suit the forecast, and say so | Weather | `test/integration/gallery.spec.ts` | `matches today's ideas to the forecast and says so` |
| The app follows the phone's light or dark theme | Styles and fonts | none | none |

## The owner, on another device (the JSON API)

| Story | Area | Spec | Test |
| --- | --- | --- | --- |
| A device app signs in and gets its own device token, not a cookie | JSON API | `test/integration/api.spec.ts` | `mints a device token, answered once, no-store, and sets no cookie` |
| A device pages through my closet | JSON API | `test/integration/api-garments.spec.ts` | `pages the closet newest first behind an opaque cursor, with the total` |
| A device uploads a garment photo and its cutout is queued | JSON API | `test/integration/api-photos.spec.ts` | `stores the photo, queues its cutout and answers the state the garment now shows` |
| A create retried by a device makes one thing | JSON API | `test/integration/api-idempotent-creates.spec.ts` | `answers 201, then 200 with the same id, then 410 once deleted` |
| A device syncs exactly what changed elsewhere since it last asked | Changes feed | `test/integration/api-changes.spec.ts` | `a device syncs, another session edits and deletes: the next sync is exactly that, then nothing` |

## A household member a wardrobe is shared with

| Story | Area | Spec | Test |
| --- | --- | --- | --- |
| I open an invite signed out and accept it in one pass | Sharing | `test/share.spec.ts` | `an invite opened signed out is accepted in one pass, the shared wardrobe is a boosted swap, and a public link ends at Stop` |
| With a view share I read the wardrobe and change nothing | Sharing | `test/integration/share.spec.ts` | `a VIEW invite lets the grantee read but not write` |
| With a manage share I add and edit the owner's garments | Sharing | `test/integration/share.spec.ts` | `a MANAGE invite upgrades the share and lets the grantee create` |
| I switch between my wardrobe and the ones shared with me | Sharing | `test/integration/share-lifecycle.spec.ts` | `the wardrobe switcher is the title’s menu: each wardrobe a page of its own, and Manage sharing` |
| I leave a share | Sharing | `test/integration/share-lifecycle.spec.ts` | `by the grantee: leaving a VIEW share ends read access` |
| I add a garment from a photo to the owner's wardrobe, and the photo is theirs | Wardrobe | `test/integration/add-from-photo.spec.ts` | `a MANAGE grantee adds from a photo to the owner's wardrobe; the photo is the owner's once saved` |
| I edit the owner's garment and land back in their wardrobe | Wardrobe | `test/integration/garment-edit.spec.ts` | `a MANAGE grantee edits through ?ownerId and is sent back there` |
| A shared garment page shows me Style this, never the owner's wears or outfits | Wardrobe | `test/integration/garment-page.spec.ts` | `shows a grantee Style this in their view, and neither wears nor outfits` |
| A shared garment page never shows me its price or repairs | Wardrobe | `test/integration/repair-cost.spec.ts` | `sees neither the price on the shared garment page nor a cost with repairs` |
| I see the owner's wishlist, read-only | Wishlist | `test/integration/wishlist.spec.ts` | `shows a VIEW grantee the owner’s wishlist, read-only` |
| I see the agent's needs for the owner, without their decisions | Wishlist | `test/integration/agent-inbox.spec.ts` | `shows a grantee the agent’s needs, without unlocks or decisions` |
| With a manage share I do the laundry: Wore today, Washed and the owner's laundry list | Wears and washes | `test/integration/wears.spec.ts` | `gives a MANAGE partner the wash state, Wore today, Washed and the laundry, never the record or away` |
| I cannot export the owner's wardrobe | Wardrobe | `test/integration/wardrobe-export.spec.ts` | `exports only the requester's own wardrobe: a MANAGE grantee is refused the owner's` |
| A wardrobe not shared with me does not exist for me | Sharing | `test/integration/auth.spec.ts` | `a wardrobe you have no share for does not exist for you` |
| Deleting my account keeps the photos I added to the owner's wardrobe | Sharing | `test/integration/user-delete.spec.ts` | `a MANAGE grantee's deletion keeps the photo they uploaded into the owner's wardrobe` |

## The owner's agent, over MCP

| Story | Area | Spec | Test |
| --- | --- | --- | --- |
| I list the tools; each write says it writes, and none deletes | MCP server | `test/integration/mcp.spec.ts` | `lists every tool; each write says it writes and none is destructive` |
| With a read-only token I am told so and offered only the reading tools | MCP server | `test/integration/mcp.spec.ts` | `is told so first, and lists exactly the tools marked writes: false` |
| I find the owner's requests, oldest first | Agent requests | `test/integration/mcp-requests.spec.ts` | `lists the oldest first with each subject through its resource mapper, and no one else’s` |
| I claim a request and answer it; a rival claim is refused | Agent requests | `test/integration/mcp-requests.spec.ts` | `answers a claim, and refuses the rival, a repeat and an unknown id in the machine’s words` |
| I read what the owner decided since my last round | Wishlist | `test/integration/mcp-agent.spec.ts` | `tells a choice, a purchase with the price paid and its wears, and an outfit loved` |
| I read the whole styling context in one call | MCP server | `test/integration/mcp-styling-context.spec.ts` | `answers the owner’s whole context, each part as its own tool does, within the size budget` |
| I read the whole closet in one answer | MCP server | `test/integration/mcp-wardrobe.spec.ts` | `answers the owner's closet with copies and wears, no wishlist and no archived` |
| I search garments as the grid filters them | MCP server | `test/integration/mcp.spec.ts` | `search_garments filters like the grid` |
| I look at a garment's photo | MCP server | `test/integration/mcp-photos.spec.ts` | `answers the garment's thumb, not the original, as an image block` |
| I read the style profile and the week's rhythm | Style profile | `test/integration/mcp-style.spec.ts` | `reads the style profile: null until saved, then every part, and the week template with its rhythm (#16)` |
| I read the outfit rules as the owner sees them | Style profile | `test/integration/mcp-style.spec.ts` | `lists the outfit rules as the Style page words them, and the avoided pairs` |
| I read wear figures as Insights shows them | Insights | `test/integration/insights.spec.ts` | `wardrobe_stats answers the same figures` |
| I judge which targets the closet already covers | Wishlist | `test/integration/mcp-agent.spec.ts` | `judges targets against the closet: owned, missing, and why` |
| I start a styling session, or continue the open one of the same title | Wishlist | `test/integration/mcp-sessions.spec.ts` | `opens a session for the token, and answers the open one of the same title, any case, without a second` |
| I open a need with a budget and a note | Wishlist | `test/integration/mcp-agent.spec.ts` | `opens a need with the agent’s token, its budget and note` |
| I suggest a product for a need, with its note, rank, price and size | Wishlist | `test/integration/mcp-agent.spec.ts` | `imports the product onto the wishlist as an option of the need, with its note, rank, price and size` |
| I cannot propose again a need the owner set aside | Wishlist | `test/integration/mcp-agent.spec.ts` | `refuses the name of a need still open, naming it, and of one set aside, with its reason` |
| I see how an option goes with the closet | Wishlist | `test/integration/goes-with.spec.ts` | `answers what the page shows` |
| I suggest outfits mixing the closet and my options | Wishlist | `test/integration/mcp-agent.spec.ts` | `proposes closet garments with an option, once` |
| I change an outfit the owner sent back, in place | Wishlist | `test/integration/session-outfits.spec.ts` | `Change this makes it the agent’s turn; suggest_outfit with outfitId revises it in place` |
| I replace the piece of an outfit that was set aside | Wishlist | `test/integration/session-outfits.spec.ts` | `revises one needing a replacement, never keeping the piece set aside` |
| I record a piece the owner still looks for, and style with it | Wishlist | `test/integration/looking-for.spec.ts` | `records one as its own, styles with it, and reads it back in the context` |
| I collect options under a piece the owner looks for, by its id alone | Wishlist | `test/integration/looking-for-options.spec.ts` | `opens a need by the piece alone, named and budgeted by it, and finds it again` |
| I finish a round: the owner gets one card and one notification | Wishlist | `test/integration/agent-round.spec.ts` | `stores the round and notifies the devices that take the agent’s rounds, once, tagged` |
| A round I leave unfinished is closed once it goes quiet | Wishlist | `test/integration/agent-round-close.spec.ts` | `closes it once quiet: the newest write’s token, no summary, the cursor untouched, one notification` |
| I withdraw a session, leaving what the owner decided | Wishlist | `test/integration/styling-sessions.spec.ts` | `withdraw_session takes what is undecided at one instant, leaves the owner’s decisions, teaches nothing` |
| I update a garment's properties as the form would | MCP server | `test/integration/mcp.spec.ts` | `update_garment writes properties through the form’s readers and condition` |
| I add a product to the wishlist from its link | Link import | `test/integration/mcp.spec.ts` | `add_garment_from_link imports to the wishlist, and list_wishlist shows it` |
| I save a garment the owner owns from its details, fetching nothing | MCP server | `test/integration/mcp-create-garment.spec.ts` | `saves an owned garment with its details in their fields, never fetching a page` |
| A link inside the household network is never fetched | Request security | `test/integration/outbound-fetch.spec.ts` | `a private address literal` |
| I add and remove capsule members | Capsules | `test/integration/mcp.spec.ts` | `set_capsule_membership adds and removes through the one writer` |
| I create an outfit planned on a day | Outfits | `test/integration/mcp.spec.ts` | `get_calendar shows the day; schedule_outfit adds outfits by occasion, each once a day` |
| I read the calendar and schedule outfits by occasion | Calendar | `test/integration/mcp.spec.ts` | `get_calendar shows the day; schedule_outfit adds outfits by occasion, each once a day` |
| I take back an outfit I planned on the wrong day or trip, and never one the owner chose | Calendar | `test/integration/mcp-unplan.spec.ts` | `takes an agent’s entry off the calendar, keeping its outfit, once` |
| I mark an outfit worn and follow the laundry | Wears and washes | `test/integration/mcp.spec.ts` | `mark_worn records the entry’s wears; laundry_status and mark_washed follow` |
| I tell my agent a piece is lent or at the repair shop, and it warns before dressing me in it | Wears and washes | `test/integration/mcp-garment-away.spec.ts` | `warns suggest_outfit, and stops ifFits only for today` |
| I have my agent log yesterday’s wear or wash, and take back a wear | Wears and washes | `test/integration/mcp-wear-days.spec.ts` | `records a wear of an earlier day, with no instant, and undoes it once` |
| I draw outfit ideas with reasons | Outfit gallery | `test/integration/gallery.spec.ts` | `outfit_ideas gives ideas with reasons, scoped like the page` |
| I read a trip with the typical weather of its days | Trips | `test/integration/climate-normals.spec.ts` | `gives get_trip the typical days, marked typical` |
| I tag an inspiration look with closet pieces | Inspiration | `test/integration/mcp-inspiration.spec.ts` | `tags a look, matched against the closet` |
| I propose garments to archive, changing nothing myself | Housekeeping proposals | `test/integration/housekeeping-proposals.spec.ts` | `writes a pending proposal and never changes a garment` |
| I read a wardrobe shared with the owner, and write nothing with a view share | Sharing | `test/integration/mcp.spec.ts` | `VIEW reads the shared wardrobe but writes nothing` |
| I compare the closet with a shared one to find gaps | Sharing | `test/integration/mcp.spec.ts` | `compare_with_shared_wardrobe finds the gaps against the shared closet` |
| What I make is shown as mine, by my token's name | MCP server | `test/integration/mcp-attribution.spec.ts` | `names the token in the API and the feed, and keeps it readable once revoked` |
| I plan the owner's week as the calendar's Plan my week does | Weekly auto-plan | `test/integration/week-plan.spec.ts` | `plans the week as the calendar does, and a retry plans nothing new` |
| A revoked token is refused, saying nothing more | MCP server | `test/integration/mcp.spec.ts` | `refuses a revoked token the same way, and says nothing more` |
| An app finds how to sign in from the 401 of a tokenless call | OAuth for /mcp | `test/integration/oauth-discovery.spec.ts` | `answers a tokenless /mcp with the 401 that names the metadata and scopes` |
| An app exchanges its code for a read-only grant | OAuth for /mcp | `test/integration/oauth-token.spec.ts` | `mints a read-only grant on the agent-token row, with both tokens, no-store` |

## A signed-out visitor

| Story | Area | Spec | Test |
| --- | --- | --- | --- |
| Any page sends me to sign in | Auth | `test/integration/web.spec.ts` | `redirects an anonymous page navigation to the login page, without warn logs` |
| Registration is open only until the first account exists | Auth | `test/integration/registration.spec.ts` | `is closed once the first account exists, and the login page says so` |
| A wrong password and an unknown email get the same answer | Auth | `test/integration/account.spec.ts` | `an unknown email gets the same answer as a wrong password` |
| A sixth sign-in attempt in a minute is refused | Auth | `test/integration/account.spec.ts` | `a sixth login attempt within a minute from one address is refused with 429` |
| A public garment link shows its name and a watermarked photo, never the owner's email | Sharing | `test/integration/share-page.spec.ts` | `previews a garment with its name and watermarked photo, never its owner's email` |
| A public outfit link shows the outfit | Sharing | `test/integration/share-page.spec.ts` | `previews an outfit with its first garment's photo, by the outfit's id` |
| An invite page never shows who sent it by email | Sharing | `test/integration/share-lifecycle.spec.ts` | `the public invite page never shows the inviter email` |
| A page that does not exist is the 404 page, not a sign-in | Layout | `test/integration/web.spec.ts` | `is the 404 page signed out too, not a login redirect` |
| A signed-out page has no dock | Layout | `test/integration/signed-out-shell.spec.ts` | `the invite landing and the 404 have no dock either` |
| Another site cannot sign me in, up or out | Request security | `test/integration/security.spec.ts` | `signs nobody in or up` |

## The operator

| Story | Area | Spec | Test |
| --- | --- | --- | --- |
| Readiness reports the running build | Health | `test/integration/api.spec.ts` | `says weather and push exist, and the build /health/ready reports` |
| With the database down, a page is the busy page and the outage one captured event | Health | `test/integration/database-unavailable.spec.ts` | `answers a signed-in page with the busy page, and an outage is one captured event` |
| A missing storage marker takes readiness down, naming the fix | Health | `test/integration/storage-marker.spec.ts` | `missing under a running server: readiness is down with the pointer` |
| The migrations leave exactly the schema the code declares | Database | `test/integration/migrations.spec.ts` | `leaves no difference between src/db/schema.ts and the migrated schema` |
| Reconciliation deletes orphaned photo files and reports lost originals | Maintenance | `test/integration/reconcile.spec.ts` | `deletes stale orphans only, reports lost originals, and a dry run changes nothing` |
| After a restore every session and token ends | Maintenance | `test/integration/after-restore.spec.ts` | `after-restore ends every session and revokes every agent and device token (#908)` |
| I add a household member from the command line, with registration closed | Auth | `test/integration/add-user.spec.ts` | `adds an account that can sign in with registration closed` |
| I set a user's password from the command line, ending their sessions | Auth | `test/integration/set-password.spec.ts` | `sets the password, signs out every session, and logs no secret` |
| I revoke every push device after rotating the token secret | Web Push | `test/integration/push-revocation.spec.ts` | `removes every account's devices and logs the count per user, never an endpoint` |
| Rotating ACCESS_TOKEN_SECRET ends every session | Auth | `test/integration/session-revocation.spec.ts` | `a rotated ACCESS_TOKEN_SECRET ends a session signed with the old one` |
| SSO off shows the password form alone | SSO | `test/integration/sso.spec.ts` | `shows the password form alone and serves no SSO route` |
| A one-time break-glass URL gets me in when the identity provider is down | SSO | `test/integration/sso.spec.ts` | `break-glass: a one-time 10-minute URL, spent by its POST alone, changing no version` |
| A request without an allowed Host is refused with a 421 | Request security | `test/integration/security.spec.ts` | `refuses a request with no Host at all with the 421, not a 500` |
| Forwarded scheme and host are believed only from a trusted proxy | Request security | `test/integration/security.spec.ts` | `believes forwarded scheme and host only from a trusted proxy` |
| Metrics are off by default | Metrics | `test/integration/metrics.spec.ts` | `has no /metrics and no beacon` |
| A crash reaches error tracking with its route, never the cookie | Metrics | `test/integration/error-tracking.spec.ts` | `sends a route's crash with its template and user, without the cookie or JWT` |
| Background removal turned off keeps photos as taken | Background removal | `test/integration/cutout-disabled.spec.ts` | `keeps an upload as taken: none, no job, the pencil and no polling` |
| Static files are served immutable for a year | PWA and the service worker | `test/integration/delivery.spec.ts` | `serves public/ files immutable for a year` |
| The seed builds a demo household to try the app | Seed personas | `test/integration/seed.spec.ts` | `shows the seeded wardrobe, outfits and calendar on the app pages` |
| The image runs as uid 1000, never root | Deployment (not auto-loaded) | none | none |
| Merging to main deploys the new build | Deployment (not auto-loaded) | none | none |
| A backup restores to a working app | Deployment (not auto-loaded) | none | none |
