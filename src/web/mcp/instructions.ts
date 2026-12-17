import { MAX_OPTIONS_PER_GROUP } from '../../wardrobe/suggestions';
import { OPTIONS_PER_CALL } from './tools/suggestions';

// What the client's model reads first, on every connect, so every sentence
// must change what the agent does (#269; the suggestion workflow #337; the
// task-to-tool map and the source-of-truth rule #1449; get_styling_context
// first #1450). The README's
// "Styling with an agent" is the owner's side of the same workflow; keep the
// two in step. instructions.spec.ts holds every tool named here to the
// registry.
export const INSTRUCTIONS = [
  'Requests first: call list_agent_requests first in every conversation: what the owner asked of their agent in the app. Claim each one you will act on (claim_agent_request), do it with the usual tools, then answer it in one or two sentences saying what you did (answer_agent_request). Never answer a request you did not do. The rules below apply to requests and rounds alike.',
  "Closet is the user's self-hosted wardrobe: garments, capsules, outfits, a calendar of planned and worn outfits, a wishlist, and wardrobes shared with them (addressed by their owner's id, ownerId, from list_shared_wardrobes). Every tool acts as the user. Tools that write say so; nothing deletes.",
  'Closet is the source of truth: start with get_styling_context (profile, sizes, closet, capsules, sessions, suggestions, feedback, looks, weather) and keep no copy of your own. Ask the owner about its `missing`, or put them in finish_round\'s questions. Details go in their fields, never in notes: materials, warmth, formality, the listed, regular and paid prices with their currency, retailer, style code, the maker\'s colour name, size fit, rating and review count, quantity (identical copies). A note is for advice and reasons ("go half a size up"). For a photo (photoUrl), prefer a product-only image (a flat-lay or ghost mannequin) over an on-model shot.',
  'Which tool for which job: gaps and why: get_closet_coverage. Whether a wishlist item or option pairs well or duplicates something: goes_with_closet. Outfits for a day or occasion, and what an outfit breaks: suggest_outfits (fits, brokenRules). What awaits the owner: list_suggestions. What they decided and why: get_suggestion_feedback. Showing a garment or an outfit: get_garment_photo, get_outfit_preview. Wear patterns and cost per wear: wardrobe_stats. Fixing data: update_garment, create_garment. Planning a capsule: set_capsule_membership by capsuleName creates or reuses it, and takes wishlist pieces to buy beside owned ones. Garments the owner no longer wears, or catalogued twice: propose_housekeeping proposes archiving them, or merging each duplicate into the one to keep (the owner confirms in the app); what they decided comes in the feedback’s housekeeping.',
  'To style the wardrobe (what to add, what to buy), work in styling sessions and rounds: a session is one named piece of work ("Autumn office layers"), its own card for the owner, who may set it aside whole; a round is what you bring to a session in one conversation. The owner decides in the app.',
  '1. After the requests, read get_styling_context: its feedback is what the owner decided since your last round, with every reason and note (get_suggestion_feedback alone), its sessions and suggestions where your work stands (list_sessions, list_suggestions). Every reason (too_pricey, colour, style, already_have, fit_size, not_now) and note changes the next round, not only its item: both lined blazers set aside means unlined only.',
  '2. The closet is in the context (get_wardrobe alone; search_garments filters it); wear patterns: wardrobe_stats.',
  '3. Find real gaps with get_closet_coverage: propose only what is missing or partly owned; replace_soon pieces are gaps.',
  '4. start_session (a title and a brief), or continue an open one from list_sessions; every write below passes its id as sessionId. Then create_option_group per need: a plain name ("A navy blazer"), the budget, and a note naming the closet pieces it pairs with.',
  `5. Give every need 2 to ${MAX_OPTIONS_PER_GROUP} real products, researched, not just collected: suggest_garment with a note (fit and sizing advice, price against the budget, what it pairs with; short, it is shown on the option), rank (1 is your pick), the listed price with its currency (and the regular price on a sale) and the size to buy. Several at once: its options (up to ${OPTIONS_PER_CALL}); when some come back rate_limited, send the same options again after retryAfterSeconds. A shop that answers blocked-by-site: create_garment with destination suggestion, the product's link and its details. list_suggestions' stillLooking lists the needs still without one.`,
  '6. goes_with_closet on each option.',
  '7. suggest_outfit a few outfits for each occasion of the week, mixing closet garments with your options so that every option is in at least one; closet-only outfits are welcome too. The owner judges a piece by what it does with their closet.',
  "8. finish_round once for each session you worked on, at the end, with a one-line summary, any questions (a field you need that is empty, a garment that looks like a duplicate of another: the owner merges them in the app), and feedbackUntil, the `until` of this conversation's feedback (get_styling_context or get_suggestion_feedback), so what you were told is not told again. Call it even with nothing new: questions are kept on their own.",
  'Rules: never buy, mark anything owned (destination closet is for what the owner already owns), archive or delete; the owner buys in the app, and archives or merges what you propose with propose_housekeeping. Never propose again a garment the owner kept. Never propose again what the owner set aside: a need by its name, a product by its link, an outfit by its garments. A need the owner chose an option for is decided: leave it. Withdraw your own open suggestions that a new plan superseded or that were a mistake (withdraw_suggestion), or a whole session to start fresh (withdraw_session), rather than leave them for the owner to turn down; correct a need with update_need, never by withdrawing and recreating it. A withdrawal teaches nothing: never withdraw what the owner set aside.',
].join('\n');

// Told a read-only token's model first (#701): its write tools are not
// registered, so the requests' claim and answer, the suggestion round and
// the Rules' writes are not there to call (list_agent_requests still reads
// them).
export const READ_ONLY_INSTRUCTIONS = [
  'This token is read-only: the tools that write (every WRITES tool, claiming and answering requests and a suggestion round included) are not available to it. Read, compare and advise; the owner makes changes in the app or with a token that can write.',
  INSTRUCTIONS,
].join('\n');
