import * as z from 'zod';
import { selectScalars } from '../../../db/select-scalars';
import type { OutfitCount } from '../../../wardrobe/goes-with';
import {
  SESSION_QUESTION_MAX,
  SESSION_QUESTIONS_MAX,
} from '../../../wardrobe/styling-sessions';
import {
  MAX_OPTIONS_PER_GROUP,
  NEED_NAME_MAX,
  NEED_NOTE_MAX,
  PICK_NOTE_MAX,
  productUrlKey,
} from '../../../wardrobe/suggestions';
import { describeError } from '../../errors';
import { type IsoDate, todayIn } from '../../../calendar-date';
import type { IdeaProblem } from '../../../wardrobe/generator';
import { DEFAULT_OCCASION, type Occasion } from '../../../wardrobe/occasions';
import {
  dryRunProposal,
  proposeOutfitTo,
  reviseProposedOutfit,
} from '../../outfits/outfit-actions';
import {
  type AgentOutfit,
  suggestedOutfitsColumns,
} from '../../outfits/proposals';
import {
  OUTFIT_GARMENTS_MAX,
  OUTFIT_NAME_MAX,
  type ProposalPlace,
} from '../../outfits/queries';
import { MCP_LINK_IMPORT_LIMIT } from '../../security/rate-limit';
import type { Actor } from '../../sharing/access';
import type { FetchedLink } from '../../wardrobe/link-import/import';
import type { LinkOverrides } from '../../wardrobe/link-import/save';
import { findGarment } from '../../wardrobe/queries';
import {
  checkSuggestionRoom,
  createNeed,
  finishAgentRound,
  needNamed,
  logSuggestedPick,
  markSuggestedPick,
  openPickOrRoom,
  updateNeed,
  withdrawSuggestion,
} from '../../wishlist/suggestion-actions';
import {
  readSuggestionFeedback,
  type SuggestionFeedback,
} from '../../wishlist/feedback';
import { notifyRounds, QUIET_PERIOD_MS } from '../../wishlist/round-end';
import { ROUND_SUMMARY_MAX } from '../../wishlist/rounds';
import {
  type AgentPick,
  type Need,
  readInbox,
  type SetAsideRow,
} from '../../wishlist/inbox';
import { actorOf, defineTool, type ToolContext } from '../tool';
import { fetchedLinkInput, isoDate, occasionInput, rowId } from './common';
import { dayOut, ideaOut } from './gallery';
import {
  CONFLICTS_DESCRIPTION,
  conflictsByGarment,
  conflictsOut,
} from './style';
import { readPiecesConflicts } from '../../style/constraints';
import { detailsChanges, GarmentDetailsInput } from './garment-details';
import {
  CallAbandoned,
  fetchGarmentFromLink,
  LinkOverrideInput,
  saveFetchedGarment,
  type SavedFromLink,
  spendLinkImport,
} from './link-import';
import { OrderedSaves } from './ordered-saves';
import {
  defaultedSessionOut,
  sessionBriefInput,
  sessionFor,
  sessionIdInput,
  sessionScopeInput,
  sessionTitleInput,
  startSessionFor,
} from './sessions';

/** What the write actions take (#712): the tool's database and the Web logger its op line goes to. */
const deps = (ctx: ToolContext) => ({ db: ctx.db, logger: ctx.webLogger });

/**
 * The agent's tools (#337; docs/plans/2026-10-05-muse-suggestions.md section
 * 5): the agent writes its suggestions as the app's own rows, through the
 * app's own writers, and reads back what the owner decided. The caller's
 * own wardrobe, no ownerId. A need is createOptionGroup's, a pick the
 * link import's garment marked by markSuggestedProduct in its transaction, an
 * outfit proposeOutfitTo's (src/web/outfits/outfit-actions.ts); list_suggestions reads the inbox and the
 * Outfits tab as their pages do, get_suggestion_feedback the decisions
 * since the agent's last call (src/web/wishlist/feedback.ts).
 *
 * The rules (doc section 5): nothing here buys, marks owned, archives or
 * deletes (a pick lands on the wishlist, an outfit is a proposal never
 * planned), and nothing set aside is proposed again: a need by its name,
 * a product by its link (productUrlKey), an outfit by its garments. The
 * agent may withdraw its own open suggestions and correct an open need's
 * words (#1358), never anything the owner decided: a withdrawal is no
 * feedback and no "never again".
 */

/** "Unlocks N" as the inbox says it: a number, or "50+" past the cap. */
function unlocksOut(count: OutfitCount | undefined): number | string | null {
  if (!count) return null;
  return count.capped ? `${count.outfits}+` : count.outfits;
}

function pickOut(pick: AgentPick, unlocks?: ReadonlyMap<number, OutfitCount>) {
  return {
    id: pick.id,
    name: pick.name,
    brand: pick.brand,
    category: pick.category,
    listedPrice: pick.listedPrice,
    regularPrice: pick.regularPrice,
    currency: pick.currency,
    sourceUrl: pick.sourceUrl,
    rank: pick.rank,
    note: pick.note,
    ...(unlocks && { unlocks: unlocksOut(unlocks.get(pick.id)) }),
  };
}

export function needOut(need: Pick<Need, 'id' | 'name' | 'budget' | 'note'>) {
  return {
    id: need.id,
    name: need.name,
    budget: need.budget,
    note: need.note,
  };
}

/** A need as list_suggestions answers it: needOut with its session. */
function inboxNeedOut(need: Need) {
  return {
    ...needOut(need),
    sessionId: need.sessionId,
    ...(need.lookingFor && { lookingForId: need.lookingFor.id }),
  };
}

/**
 * What the owner set aside of the agent's: needs, and options of needs
 * (their own wishlist items set aside are theirs, not the agent's to hear
 * of). Each with the reason and the owner's note. The agent's own
 * withdrawals are withdrawnOut's.
 */
function setAsideOut(
  needs: readonly Need[],
  options: readonly { pick: AgentPick; need: Need }[],
) {
  return {
    needs: needs.map((need) => ({
      ...inboxNeedOut(need),
      reason: need.dismissedReason,
      ownerNote: need.ownerNote,
    })),
    options: options.map(({ pick, need }) => ({
      id: pick.id,
      name: pick.name,
      sourceUrl: pick.sourceUrl,
      needId: need.id,
      sessionId: need.sessionId,
      reason: pick.dismissedReason,
      note: pick.dismissedNote,
    })),
  };
}

/**
 * What the agent withdrew and the owner has not undone (#1358): needs, and
 * options (of an open need, or none); a withdrawn need's options come back
 * with it, so they are not listed apart.
 */
function withdrawnOut(
  needs: readonly Need[],
  options: readonly Extract<SetAsideRow, { kind: 'pick' }>[],
) {
  return {
    needs: needs.map(inboxNeedOut),
    options: options.map(({ pick, need }) => ({
      id: pick.id,
      name: pick.name,
      sourceUrl: pick.sourceUrl,
      needId: need?.id ?? null,
      // A lone (legacy) suggestion is in no session.
      sessionId: need?.sessionId ?? null,
    })),
  };
}

/** update_need's fields: create_option_group's, null clearing the budget or note. */
const needNameInput = () =>
  z
    .string()
    .trim()
    .min(1)
    .max(NEED_NAME_MAX)
    .describe('What it is, in plain words: "White leather sneakers".');
const needBudgetInput = () =>
  z
    .number()
    .nonnegative()
    .max(99_999_999)
    .describe('The most one should cost, in US dollars.');
const needNoteInput = () =>
  z
    .string()
    .trim()
    .min(1)
    .max(NEED_NOTE_MAX)
    .describe(
      'Why the wardrobe needs it, naming the closet pieces it pairs with: shown behind a tap.',
    );

/** The piece the owner is looking for that a need is for (#1535). */
const lookingForIdInput = () =>
  rowId().describe(
    "The piece the owner is looking for that this is for (get_styling_context's lookingFor): the need takes its name unless you give one, and always its budget (give none: update_garment's lookingForBudget sets it), and what the owner buys takes the piece's place in their outfits.",
  );

/** A budget given with lookingForId: refused, never dropped, so the agent knows where it goes. */
const PIECE_BUDGET =
  "A need for a piece takes the piece's budget: leave budget out, and set lookingForBudget with update_garment.";

/** A need's budget as the writers store it: per piece, '300.00'; null for none. */
const storedBudget = (budget: number | undefined) =>
  budget === undefined ? null : budget.toFixed(2);

/**
 * One product suggest_garment takes: the call's own fields, or one of its
 * `options` (#1442). Its need and session each by id or by name (#1490):
 * optional fields and a one-of check (productPlacementIssues), never a
 * union, which MCP clients refuse.
 */
const SuggestOptionFields = z.strictObject({
  url: fetchedLinkInput(),
  groupId: rowId()
    .optional()
    .describe(
      'The need, from create_option_group or list_suggestions; or give needName.',
    ),
  needName: needNameInput()
    .optional()
    .describe(
      'The need by name instead of groupId, in plain words ("A rain jacket"): your open need of that name is added to, otherwise it is created as create_option_group creates it (refused alike when the owner chose or set aside a need of that name).',
    ),
  lookingForId: lookingForIdInput().optional(),
  budget: needBudgetInput()
    .optional()
    .describe(
      'With needName, a new need’s budget: the most one should cost, in US dollars. Never with lookingForId, whose budget is the piece’s.',
    ),
  needNote: needNoteInput()
    .optional()
    .describe(
      'With needName, a new need’s note: why the wardrobe needs it, naming the closet pieces it pairs with.',
    ),
  sessionId: sessionIdInput(),
  sessionTitle: sessionTitleInput()
    .optional()
    .describe(
      'The session by title instead of sessionId: the open session of that title, otherwise a new one, as start_session opens it.',
    ),
  sessionBrief: sessionBriefInput()
    .optional()
    .describe('With sessionTitle, a new session’s brief.'),
  note: z
    .string()
    .trim()
    .min(1)
    .max(PICK_NOTE_MAX)
    .optional()
    .describe(
      `Why this option, in at most ${PICK_NOTE_MAX} characters: material, fit and sizing, price against the budget, what it pairs with.`,
    ),
  rank: z
    .number()
    .int()
    .min(1)
    .max(MAX_OPTIONS_PER_GROUP)
    .optional()
    .describe('Your place for it among the need’s options: 1 is your pick.'),
  ...GarmentDetailsInput,
  size: GarmentDetailsInput.size.describe(
    'The size to buy (XL is stored as X-Large); null clears what the page gave.',
  ),
  ...LinkOverrideInput,
  sourceUrl: LinkOverrideInput.sourceUrl.describe(
    'The product link to keep instead of `url` (an absolute http(s) URL, never blank), the one judged for "suggested before": required when `url` is an image link, which is refused after the fetch with nothing saved.',
  ),
});

/** A product as the agent names it: its need and session by id or by name. */
type SuggestInput = z.output<typeof SuggestOptionFields>;

/** A product placed (placeOption): its need's and session's ids. */
type SuggestOption = Omit<
  SuggestInput,
  | 'groupId'
  | 'needName'
  | 'lookingForId'
  | 'budget'
  | 'needNote'
  | 'sessionId'
  | 'sessionTitle'
  | 'sessionBrief'
> & { groupId: number; sessionId: number };

/**
 * A product's one-of checks (#1490): its need by groupId, or by needName
 * or the piece it is for (lookingForId, #1535; both name one need); its session by sessionId or sessionTitle, at most one
 * (neither: the only open session); a new need's and session's words only
 * beside the name that creates them.
 */
function productPlacementIssues(
  product: Partial<SuggestInput>,
): { path: string; message: string }[] {
  const given = (value: unknown) => value !== undefined;
  const issues: { path: string; message: string }[] = [];
  const named = given(product.needName) || given(product.lookingForId);
  if (given(product.groupId) === named) {
    issues.push({
      path: 'groupId',
      message: named
        ? 'Give groupId, or needName or lookingForId, not both.'
        : 'Give the need: groupId (from create_option_group), needName or lookingForId.',
    });
  }
  if (!named && (given(product.budget) || given(product.needNote))) {
    issues.push({
      path: 'needName',
      message:
        'budget and needNote describe a new need: give them with needName or lookingForId (update_need corrects one).',
    });
  }
  if (given(product.lookingForId) && given(product.budget)) {
    issues.push({ path: 'budget', message: PIECE_BUDGET });
  }
  if (given(product.sessionId) && given(product.sessionTitle)) {
    issues.push({
      path: 'sessionId',
      message: 'Give sessionId or sessionTitle, not both.',
    });
  }
  if (!given(product.sessionTitle) && given(product.sessionBrief)) {
    issues.push({
      path: 'sessionTitle',
      message:
        'sessionBrief describes a new session: give it with sessionTitle.',
    });
  }
  return issues;
}

/** One of suggest_garment's `options`: a product's fields, checked as the one-product form is. */
const SuggestOptionInput = SuggestOptionFields.superRefine((product, check) => {
  for (const { path, message } of productPlacementIssues(product)) {
    check.addIssue({ code: 'custom', path: [path], message });
  }
});

/**
 * The most `options` one call takes (owner decision on #1442): one window
 * of the link-import budget, which stays MCP_LINK_IMPORT_LIMIT, so a call
 * never asks for more fetches than a minute allows.
 */
export const OPTIONS_PER_CALL = MCP_LINK_IMPORT_LIMIT.max;

/**
 * What a product's placement tells the agent beside its answer (#1490):
 * the session a write fell to when it named none (defaultedSessionOut),
 * and the open need a needName reused with the budget and note it kept,
 * so a budget or needNote the call gave and the need did not take shows.
 */
type PlacementOut = {
  defaultedSession?: { id: number; title: string };
  needReused?: { id: number; budget: string | null; note: string | null };
};

/**
 * A product's need and session as ids (#1490): the session named, opened
 * by title through start_session's writer, or the calling token's only
 * open one (sessionFor); then the need named, or by name through needNamed
 * (create_option_group's writer, an open need of the name answered). The
 * writes come before the room check and the fetch, so a product refused
 * after them leaves its new session and need for the retry to find by name.
 */
async function placeOption(
  ctx: ToolContext,
  actor: Actor,
  {
    groupId,
    needName,
    lookingForId,
    budget,
    needNote,
    sessionId,
    sessionTitle,
    sessionBrief,
    ...product
  }: SuggestInput,
): Promise<{ option: SuggestOption; out: PlacementOut }> {
  const session =
    sessionTitle === undefined
      ? await sessionFor(ctx, sessionId)
      : {
          id: (
            await startSessionFor(ctx, {
              title: sessionTitle,
              brief: sessionBrief ?? null,
              requestId: null,
              capsuleId: null,
            })
          ).id,
          defaulted: undefined,
        };
  const out: PlacementOut = { ...defaultedSessionOut(session) };
  if (groupId !== undefined) {
    return { option: { ...product, groupId, sessionId: session.id }, out };
  }
  // productPlacementIssues lets no product through without one of them.
  if (needName === undefined && lookingForId === undefined) {
    throw new Error('suggest_garment called without a need');
  }
  const need = await needNamed(deps(ctx), actor, {
    name: needName,
    budget: storedBudget(budget),
    note: needNote ?? null,
    tokenId: ctx.tokenId,
    sessionId: session.id,
    lookingForId,
  });
  if (!need.created) {
    out.needReused = { id: need.id, budget: need.budget, note: need.note };
  }
  return {
    option: { ...product, groupId: need.id, sessionId: session.id },
    out,
  };
}

/** The product a pick keeps and is judged by ("suggested before"): a sourceUrl over `url`. */
const productOf = (option: SuggestOption) => option.sourceUrl ?? option.url;

/** An option's link import: its fetches, begun by the caller, and its save. */
interface OptionImport {
  begin: () => Promise<FetchedLink>;
  save: (fetched: Promise<FetchedLink>) => Promise<SavedFromLink>;
}

/**
 * One option's link import (suggest_garment's one product, and each of its
 * `options`) in its two halves: the fetch, which stores nothing, then the
 * garment on the wishlist marked as the pick in its own transaction, then
 * its op line. The caller has judged the need's room, then spent the
 * budget (spendLinkImport), so a refused option spends neither the budget
 * nor a fetch.
 */
function optionImport(
  ctx: ToolContext,
  actor: Actor,
  option: SuggestOption,
): OptionImport {
  const {
    url,
    groupId,
    sessionId,
    note,
    rank,
    sourceUrl,
    photoUrl,
    ...details
  } = option;
  const provenance = {
    tokenId: ctx.tokenId,
    groupId,
    note: note ?? null,
    rank: rank ?? null,
  };
  const overrides: LinkOverrides = {
    url,
    destination: 'wishlist',
    changes: { ...detailsChanges(details), sourceUrl },
    photoUrl,
  };
  return {
    begin: () => fetchGarmentFromLink(ctx, overrides),
    save: async (fetched) => {
      const saved = await saveFetchedGarment(
        ctx,
        { ownerId: ctx.userId, isOwner: true },
        await fetched,
        overrides,
        {
          requireProductLink: true,
          // In the garment's transaction, judged again under the owner
          // lock: a need decided or filled during the fetch, or the same
          // link marked by a call alongside, rolls the garment back.
          withGarment: (tx, garmentId) =>
            markSuggestedPick(
              tx,
              actor,
              garmentId,
              provenance,
              productOf(option),
              sessionId,
            ),
        },
      );
      logSuggestedPick({ logger: ctx.webLogger }, actor, saved.id, provenance);
      return saved;
    },
  };
}

type OptionAnswer = PlacementOut &
  (
    | { index: number; status: 'created' | 'existing'; garmentId: number }
    | { index: number; status: 'refused' | 'rate_limited'; error: string }
  );

/**
 * How many of a call's `options` are fetched, or fetched and waiting for
 * their save, at once (#1524): each may hold a photo of up to 15 MB until
 * it is saved.
 */
export const OPTIONS_FETCHED_AT_ONCE = 5;

/** What an option not saved yet will take, for the ones after it to be judged by (openPickAfter). */
type OptionAhead = Pick<SuggestOption, 'groupId'> & {
  productKey: string | undefined;
};

/** An option tried: its answer (an imported one's comes with its save), and the budget's end when it ran out on it. */
interface TriedOption {
  answer: Promise<OptionAnswer>;
  limited?: { error: string; retryAfterSeconds: number };
}

/**
 * An option's 4xx refusal as its answer. A 5xx or an unexpected error is
 * thrown, ending the call, and so is a client gone: nothing more is placed.
 */
function refusedOption(
  error: unknown,
  index: number,
  out: PlacementOut,
): OptionAnswer {
  const { status, message, unexpected } = describeError(error);
  if (unexpected || status >= 500 || error instanceof CallAbandoned) {
    throw error;
  }
  return {
    index,
    status: status === 429 ? 'rate_limited' : 'refused',
    error: message,
    ...out,
  };
}

/**
 * The need's open pick of this product (openPickOrRoom), judged as if every
 * option before it were saved. The database does not show the ones still
 * in `line`, so where one could change the answer (the same product, or
 * the need's last place) they are saved first: whether they take it is
 * known only then, since a fetch may be refused.
 */
async function openPickAfter(
  ctx: ToolContext,
  actor: Actor,
  option: SuggestOption,
  line: OrderedSaves<OptionAhead>,
): Promise<number | undefined> {
  const judge = (coming: number) =>
    openPickOrRoom(
      ctx.db,
      actor,
      option.groupId,
      productOf(option),
      option.sessionId,
      coming,
    );
  const productKey = productUrlKey(productOf(option));
  if (
    productKey !== undefined &&
    line.ahead.some((ahead) => ahead.productKey === productKey)
  ) {
    await line.drained();
  }
  // Counted before the read: one saved meanwhile is counted twice, which
  // only waits when it need not, never the other way round.
  const coming = line.ahead.filter(
    (ahead) => ahead.groupId === option.groupId,
  ).length;
  const judged = await judge(coming);
  if (!judged.depends) return judged.open?.id;
  await line.drained();
  return (await judge(0)).open?.id;
}

/**
 * One of suggest_garment's `options` tried in its turn: placed (placeOption),
 * then `existing` before any spend (openPickAfter), then the budget spent
 * and its import begun, its answer coming with its save.
 */
async function tryOption(
  ctx: ToolContext,
  actor: Actor,
  index: number,
  input: SuggestInput,
  line: OrderedSaves<OptionAhead>,
): Promise<TriedOption> {
  // What a placement told is answered even when the option then fails.
  let out: PlacementOut = {};
  try {
    const placed = await placeOption(ctx, actor, input);
    const { option } = placed;
    out = placed.out;
    const openId = await openPickAfter(ctx, actor, option, line);
    if (openId !== undefined) {
      const answer: OptionAnswer = {
        index,
        status: 'existing',
        garmentId: openId,
        ...out,
      };
      return { answer: Promise.resolve(answer) };
    }
    await spendLinkImport(ctx);
    const { begin, save } = optionImport(ctx, actor, option);
    const answer = line.add<FetchedLink, OptionAnswer>(
      {
        groupId: option.groupId,
        productKey: productUrlKey(productOf(option)),
      },
      begin,
      async (fetched) => {
        try {
          const { id } = await save(fetched);
          return { index, status: 'created', garmentId: id, ...out };
        } catch (error) {
          return refusedOption(error, index, out);
        }
      },
    );
    return { answer };
  } catch (error) {
    const answer = refusedOption(error, index, out);
    const refused = { answer: Promise.resolve(answer) };
    if (answer.status !== 'rate_limited') return refused;
    const { message, retryAfterSeconds } = describeError(error);
    return {
      ...refused,
      limited: {
        error: message,
        retryAfterSeconds:
          retryAfterSeconds ?? MCP_LINK_IMPORT_LIMIT.timeWindow / 1000,
      },
    };
  }
}

/**
 * suggest_garment's `options` (#1442): each the one-product path in its own
 * transaction, answered by its index as if they ran one after another.
 * They are placed, spent for and saved in that order; only their fetches
 * overlap, OPTIONS_FETCHED_AT_ONCE at a time (#1524). Idempotent:
 * an option already open in its need answers `existing` before any fetch,
 * so a retry after a partial round completes it without duplicates. A
 * refusal is that option's alone; once the link-import budget is spent the
 * rest are `rate_limited` untried, with the seconds until its window ends.
 * A 5xx or an unexpected error ends the call as the one-product form's
 * would: what committed before it stays, and the retry finds it; the
 * fetches begun after it are let finish and dropped, nothing of them stored.
 * Those options had been placed and spent for: their new needs stay, empty,
 * for the retry to find by name, and their imports are not given back.
 */
async function suggestOptions(
  ctx: ToolContext,
  options: readonly SuggestInput[],
) {
  const actor = actorOf(ctx);
  const line = new OrderedSaves<OptionAhead>(OPTIONS_FETCHED_AT_ONCE);
  const coming: Promise<OptionAnswer>[] = [];
  let limited: TriedOption['limited'];
  try {
    for (const [index, option] of options.entries()) {
      if (limited) {
        // Untried: only the refusal, not the placement the spent one told.
        const { error } = limited;
        coming.push(Promise.resolve({ index, status: 'rate_limited', error }));
        continue;
      }
      await line.room();
      const tried = await tryOption(ctx, actor, index, option, line);
      limited = tried.limited;
      coming.push(tried.answer);
    }
  } finally {
    // No work outlives the call. When a save failed too, its error is
    // thrown over the loop's: it is the earlier option's.
    await line.drained();
  }
  const answers = await Promise.all(coming);
  logUnsaved(ctx, answers);
  // The profile read once for every option in place (#1385).
  const conflicts = conflictsByGarment(
    await readPiecesConflicts(
      ctx.db,
      ctx.userId,
      answers.flatMap((answer) =>
        'garmentId' in answer ? [answer.garmentId] : [],
      ),
    ),
  );
  return {
    options: answers.map((answer) =>
      'garmentId' in answer
        ? { ...answer, conflicts: conflicts(answer.garmentId) }
        : answer,
    ),
    ...(limited && { retryAfterSeconds: limited.retryAfterSeconds }),
  };
}

/**
 * The options not in place, at debug: each created one logged its own op
 * line, and a door logs no outcome at info (guards.conf [op-logs]); the
 * call's Mcp line says ok, the answer says which were refused.
 */
function logUnsaved(ctx: ToolContext, answers: readonly OptionAnswer[]) {
  const unsaved = answers.flatMap((answer) =>
    'error' in answer
      ? [
          `option ${answer.index} ${answer.status}${answer.status === 'refused' ? ` (${answer.error})` : ''}`,
        ]
      : [],
  );
  if (unsaved.length === 0) return;
  ctx.webLogger.debug(
    `Suggested options by user ${ctx.userId} (MCP, token ${ctx.tokenId}): ${answers.length - unsaved.length} of ${answers.length} in place; ${unsaved.join(', ')}`,
  );
}

/** suggest_garment's one product, answered with the garment as it was saved. */
async function suggestOneOption(ctx: ToolContext, input: SuggestInput) {
  const actor = actorOf(ctx);
  const { option, out } = await placeOption(ctx, actor, input);
  // The need's room before the rate limit and the fetch, so a refused
  // call spends neither.
  await checkSuggestionRoom(
    ctx.db,
    actor,
    option.groupId,
    productOf(option),
    option.sessionId,
  );
  await spendLinkImport(ctx);
  const { begin, save } = optionImport(ctx, actor, option);
  const saved = await save(begin());
  const suggested = (await findGarment(ctx.db, saved.id, {
    ownerId: ctx.userId,
    role: 'OWN',
  }))!;
  const conflicts = conflictsByGarment(
    await readPiecesConflicts(ctx.db, ctx.userId, [saved.id]),
  );
  return {
    id: suggested.id,
    groupId: option.groupId,
    sessionId: option.sessionId,
    name: suggested.name,
    brand: suggested.brand,
    category: suggested.category,
    type: suggested.type,
    listedPrice: suggested.listedPrice,
    regularPrice: suggested.regularPrice,
    currency: suggested.currency,
    size: suggested.size,
    notices: saved.notices,
    confidence: saved.confidence,
    conflicts: conflicts(saved.id),
    ...out,
  };
}

/** The entries an unscoped read holds of each history list, the newest. */
export const HISTORY_SHOWN = 15;

/** The entries an unscoped feedback read with no cursor holds of each list, the newest. */
const FEEDBACK_SHOWN = 30;

/**
 * How many entries each history list left out, by the list's name: the
 * answer's `older`, absent when none did.
 */
function olderOut(counts: Record<string, number>) {
  const cut = Object.entries(counts).filter(([, count]) => count > 0);
  return cut.length > 0 ? { older: Object.fromEntries(cut) } : {};
}

/** The `shown` rows decided last, in the order they came; of a tie, the later. */
function newestDecided<T>(
  rows: readonly T[],
  shown: number,
  decidedAt: (row: T) => string | null,
): readonly T[] {
  if (rows.length <= shown) return rows;
  const time = (row: T) => Date.parse(decidedAt(row)!);
  const kept = new Set(
    rows
      .toReversed()
      .sort((a, b) => time(b) - time(a))
      .slice(0, shown),
  );
  return rows.filter((row) => kept.has(row));
}

/**
 * The inbox's history as list_suggestions answers it: what was set aside or
 * withdrawn. An unscoped read (`shown` finite) holds each list's newest and
 * counts the rest (`older`); what is standing is never cut.
 */
function historyOut(
  inbox: Awaited<ReturnType<typeof readInbox>>,
  shown: number,
) {
  const older: Record<string, number> = {};
  const newest = <T>(
    list: string,
    rows: readonly T[],
    decidedAt: (row: T) => string | null,
  ) => {
    const kept = newestDecided(rows, shown, decidedAt);
    older[list] = rows.length - kept.length;
    return kept;
  };
  const needs = (list: string, rows: readonly Need[]) =>
    newest(list, rows, (need) => need.decidedAt);
  const needRows = (rows: readonly SetAsideRow[]) =>
    rows.flatMap((row) => (row.kind === 'need' ? [row.need] : []));
  return {
    setAside: setAsideOut(
      needs('setAside.needs', needRows(inbox.setAside)),
      newest(
        'setAside.options',
        inbox.setAside.flatMap((row) =>
          row.kind === 'pick' && row.need && 'dismissedNote' in row.pick
            ? [{ pick: row.pick, need: row.need }]
            : [],
        ),
        ({ pick }) => pick.dismissedAt,
      ),
    ),
    withdrawn: withdrawnOut(
      needs('withdrawn.needs', needRows(inbox.withdrawn)),
      newest(
        'withdrawn.options',
        inbox.withdrawn.flatMap((row) => (row.kind === 'pick' ? [row] : [])),
        ({ pick }) => pick.dismissedAt,
      ),
    ),
    sessionSetAside: needs('sessionSetAside', inbox.sessionSetAside).map(
      inboxNeedOut,
    ),
    older,
  };
}

/**
 * list_suggestions' answer from the inbox's read (readInbox) and the
 * agent's outfits (suggestedOutfitsColumns): get_styling_context's
 * suggestions too (tools/styling-context.ts). `sessionId` is the scope
 * both were read with: a session's answer is whole.
 */
export function suggestionsOut(
  inbox: Awaited<ReturnType<typeof readInbox>>,
  {
    outfits,
    olderOutfits = 0,
  }: { outfits: readonly AgentOutfit[]; olderOutfits?: number },
  sessionId: number | undefined,
) {
  const { older, ...history } = historyOut(
    inbox,
    sessionId === undefined ? HISTORY_SHOWN : Infinity,
  );
  return {
    needs: inbox.groups.map(({ need, options, unlocks }) => ({
      ...inboxNeedOut(need),
      options: options.map((pick) => pickOut(pick, unlocks)),
    })),
    readyToBuy: inbox.readyToBuy.map(({ need, pick }) => ({
      need: inboxNeedOut(need),
      chosen: pickOut(pick),
    })),
    stillLooking: inbox.stillLooking.map(inboxNeedOut),
    ...history,
    outfits: outfits.map((outfit) => ({
      id: outfit.id,
      sessionId: outfit.sessionId,
      name: outfit.name,
      note: outfit.note,
      reaction: outfit.reaction,
      reason: outfit.dismissedReason,
      ownerNote: outfit.ownerNote,
      pieces: outfit.pieces.map((piece) => ({
        id: piece.id,
        name: piece.name,
        status: piece.status,
        ...(piece.lookingFor && { lookingFor: true }),
        setAside: piece.setAside,
      })),
    })),
    ...olderOut({ ...older, outfits: olderOutfits }),
  };
}

/**
 * list_suggestions' `stale` (#1478): of the inbox's open needs, the open
 * options (no owner decision yet) suggested `days` or more ago, oldest
 * first. Read from readInbox's own rows, no state of its own.
 */
function staleOptionsOut(
  inbox: Awaited<ReturnType<typeof readInbox>>,
  days: number,
) {
  return inbox.groups
    .flatMap(({ need, options }) =>
      options
        .filter((pick) => pick.ageDays >= days)
        .map((pick) => ({
          id: pick.id,
          name: pick.name,
          sourceUrl: pick.sourceUrl,
          needId: need.id,
          sessionId: need.sessionId,
          ageDays: pick.ageDays,
        })),
    )
    .sort((a, b) => b.ageDays - a.ageDays || a.id - b.id);
}

/**
 * suggest_outfit's checks, for dryRun (#1476) and ifFits (#1491):
 * dryRunProposal's checks and the Ideas tab's score, answered as
 * outfit_ideas answers an idea (dayOut, ideaOut). A refusal is part of the
 * answer, never the tool error.
 */
async function checkOutfit(
  ctx: ToolContext,
  input: ProposalPlace & {
    garmentIds: number[];
    date: IsoDate | undefined;
    occasion: Occasion;
  },
) {
  const now = new Date();
  const today = todayIn(ctx.timeZone, now);
  const day = input.date ?? today;
  const { refusal, alreadyProposed, judged, conflicts } = await dryRunProposal(
    { ...deps(ctx), weather: ctx.weather },
    actorOf(ctx),
    { ...input, today, day },
    now,
  );
  return {
    wouldPropose: refusal === null && alreadyProposed === null,
    alreadyProposed,
    refusal: refusal && {
      status: refusal.statusCode,
      message: refusal.message,
    },
    day,
    occasion: input.occasion,
    ...dayOut(input.occasion, judged.weather),
    outfit: { ...ideaOut(judged.idea), coloursGo: judged.coloursGo },
    away: judged.away,
    conflicts: conflicts.map((piece) => ({
      garmentId: piece.garmentId,
      conflicts: conflictsOut(piece.conflicts),
    })),
  };
}

/** Which of suggest_outfit's date and occasion the call gave (ifFits judges only those). */
interface IfFitsAsked {
  date: boolean;
  /** The date it gave is today. */
  today: boolean;
  occasion: boolean;
}

/**
 * What ifFits writes on (#1491): the proposal would go ahead (no refusal,
 * not proposed already) and the outfit breaks none of the owner's rules or
 * avoided pairs ('breaks-rule'). The weather's problems stop it only when
 * the call named the day (`date`), formality's only when it named the
 * occasion: the defaults (today, all-day) are a guess, and a winter outfit
 * proposed in July, or a dressy one for later, is no misfit. A piece away
 * stops it only when the call named today: a proposal is usually for later,
 * when it is back. conflicts and
 * coloursGo are answered and never stop it: a conflict is a warning
 * (INSTRUCTIONS), and the note says why the piece is worth it.
 */
function checksPass(
  checked: Awaited<ReturnType<typeof checkOutfit>>,
  asked: IfFitsAsked,
) {
  const problems = [
    ...checked.outfit.problems,
    ...(checked.away.length > 0 ? (['away'] as const) : []),
  ];
  return (
    checked.wouldPropose &&
    problems.every((problem) => !blocksIfFits(problem, asked))
  );
}

function blocksIfFits(
  problem: IdeaProblem | 'away',
  asked: IfFitsAsked,
): boolean {
  switch (problem) {
    case 'away':
      return asked.today;
    case 'breaks-rule':
      return true;
    case 'too-casual':
    case 'too-dressy':
      return asked.occasion;
    default:
      // The forecast's (FIT_PROBLEMS, weather/match.ts).
      return asked.date;
  }
}

type OutfitProposal = ProposalPlace & {
  garmentIds: number[];
  name: string | null;
  note: string | null;
};

/** suggest_outfit's write, plain or after ifFits' checks: the outfit's id, and alreadyProposed when it was. */
async function proposeOutfitOut(ctx: ToolContext, input: OutfitProposal) {
  const content = { garmentIds: input.garmentIds, name: input.name };
  const mark = { tokenId: ctx.tokenId, note: input.note };
  if (input.outfitId !== undefined) {
    return reviseProposedOutfit(deps(ctx), actorOf(ctx), input, content, mark);
  }
  const proposed = await proposeOutfitTo(deps(ctx), actorOf(ctx), content, {
    ...mark,
    sessionId: input.sessionId,
  });
  return 'alreadyProposed' in proposed
    ? { id: proposed.id, alreadyProposed: proposed.alreadyProposed }
    : { id: proposed.id };
}

/**
 * suggest_outfit with ifFits (#1491): the checks, then the plain write only
 * when they pass. proposeOutfitTo judges the garments and the session again
 * as it writes, so what changed since the check (or a session with no room,
 * which the check never asks) is its refusal, the tool error, with nothing
 * written; a concurrent identical proposal answers alreadyProposed.
 */
async function proposeIfFits(
  ctx: ToolContext,
  check: Parameters<typeof checkOutfit>[1],
  asked: IfFitsAsked,
  proposal: OutfitProposal,
) {
  const checked = await checkOutfit(ctx, check);
  if (!checksPass(checked, asked)) return { proposed: false, ...checked };
  const written = await proposeOutfitOut(ctx, proposal);
  return { proposed: !('alreadyProposed' in written), ...checked, ...written };
}

/**
 * A feedback read's lists cut to their last FEEDBACK_SHOWN, the newest (the
 * statement orders each oldest first, `wears` by garment), with `older`.
 */
function newestFeedback(feedback: SuggestionFeedback) {
  const { needs, picksSetAside, purchases, outfits, wears } = feedback;
  const older = (rows: readonly unknown[]) => rows.length - FEEDBACK_SHOWN;
  return {
    ...feedback,
    needs: needs.slice(-FEEDBACK_SHOWN),
    picksSetAside: picksSetAside.slice(-FEEDBACK_SHOWN),
    purchases: purchases.slice(-FEEDBACK_SHOWN),
    outfits: outfits.slice(-FEEDBACK_SHOWN),
    wears: wears.slice(-FEEDBACK_SHOWN),
    ...olderOut({
      needs: older(needs),
      picksSetAside: older(picksSetAside),
      purchases: older(purchases),
      outfits: older(outfits),
      wears: older(wears),
    }),
  };
}

/**
 * get_suggestion_feedback's read, a pure one: the token's cursor is only
 * read (finish_round moves it). get_styling_context reads it too. An
 * unscoped read's `until` is recorded as the token's last served
 * (ToolContext.feedbackServed), finish_round's default feedbackUntil.
 */
export async function readAgentFeedback(
  ctx: ToolContext,
  { all, sessionId }: { all: boolean; sessionId: number | null },
) {
  const read = await readSuggestionFeedback(ctx.db, {
    ownerId: ctx.userId,
    tokenId: ctx.tokenId,
    all,
    sessionId,
  });
  // With no cursor it is the whole history: bounded, but a session's is
  // whole, and a read from a cursor never loses a decision.
  const feedback =
    read.since === null && sessionId === null ? newestFeedback(read) : read;
  if (feedback.until !== null) ctx.feedbackServed.record(feedback.until);
  ctx.webLogger.debug(
    `Suggestion feedback read by user ${ctx.userId} (MCP, token ${ctx.tokenId}${all ? ', all' : ''}${sessionId === null ? '' : `, session ${sessionId}`}): ${feedback.needs.length} needs, ${feedback.picksSetAside.length} set aside, ${feedback.purchases.length} purchases, ${feedback.outfits.length} outfits, ${feedback.housekeeping.length} housekeeping`,
  );
  return feedback;
}

export const suggestionTools = [
  defineTool({
    name: 'list_suggestions',
    title: 'List your suggestions',
    description:
      "What you have suggested to the owner and where each stands, as their Wishlist inbox and Outfits tab show it: `needs` open with their options (each with `unlocks`, the outfits it makes with the closet), `readyToBuy` (chosen, not bought), `stillLooking` (open needs with no open option: give them options), `setAside` (turned down, with the reason and note: never propose them again), `withdrawn` (taken back by you: no signal, you may propose them again), `sessionSetAside` (set aside with their whole session: you may propose them again in another session), and your `outfits` (proposed, loved, declined with a reason, `session_set_aside` or `withdrawn`, the last two proposable again). Every item names its `sessionId`. Without `sessionId`, `setAside`, `withdrawn`, `sessionSetAside` and declined outfits hold only their newest (`older` counts the rest); with it, that session's, all of them. Needs settled by a purchase are in get_suggestion_feedback.",
    input: z.object({
      sessionId: sessionScopeInput(),
      staleAfterDays: z
        .number()
        .int()
        .min(1)
        .max(365)
        .optional()
        .describe(
          'Also answers `stale`: the open options of open needs suggested at least this many days ago that the owner has neither chosen nor set aside, each with its `ageDays`. Replace or withdraw them (withdraw_suggestion), or ask the owner in finish_round.',
        ),
    }),
    writes: false,
    async run({ sessionId, staleAfterDays }, ctx) {
      const [inbox, read] = await Promise.all([
        readInbox(ctx.db, {
          ownerId: ctx.userId,
          viewerId: ctx.userId,
          role: 'OWN',
          sessionId,
        }),
        selectScalars(
          ctx.db,
          suggestedOutfitsColumns(ctx.userId, sessionId, HISTORY_SHOWN),
        ),
      ]);
      const answer = suggestionsOut(inbox, read, sessionId);
      if (staleAfterDays === undefined) return answer;
      return { ...answer, stale: staleOptionsOut(inbox, staleAfterDays) };
    },
  }),

  defineTool({
    name: 'get_suggestion_feedback',
    title: 'Get the owner’s feedback on your suggestions',
    description:
      "What the owner decided about your suggestions since your last round ended (first read: all): `needs` decided (chosen, bought, set aside with a reason and note), `picksSetAside` (options turned down: their reason and note), `purchases` (price paid; `different` when they bought something else), `outfits` (loved, declined with a reason, undone, or `reaction: revise` with an `ownerNote` saying what to change: change that outfit with suggest_outfit and its outfitId), `wears` (each bought suggestion's wear count) and `housekeeping` (your proposals confirmed, dismissed or expired; never propose a kept garment again soon). It changes nothing: it stays new until finish_round ends a round with this answer's `until`, so a lost answer is told again. Every item names its `sessionId` (an item may be told twice; its id says which). `all: true` ignores your last round. It and a first read hold only each list's newest (`older` counts the rest), unless `sessionId` is given: that session's, all of it, `until` null.",
    input: z.object({
      all: z
        .boolean()
        .optional()
        .describe(
          'From the start, not only what is new since your last round.',
        ),
      sessionId: sessionScopeInput(),
    }),
    // A pure read: the cursor moves only when a round ends (#337 part
    // A2's finish_round takes `until`), so a lost answer is told again.
    writes: false,
    async run({ all, sessionId }, ctx) {
      return readAgentFeedback(ctx, {
        all: all ?? false,
        sessionId: sessionId ?? null,
      });
    },
  }),

  defineTool({
    name: 'create_option_group',
    title: 'Create a need',
    description: `WRITES: one need the owner's wardrobe has ("A navy blazer"), to hold 2 to ${MAX_OPTIONS_PER_GROUP} options you then add with suggest_garment. It shows on the owner's Wishlist inbox, open until they choose, buy, or set it aside. A need of the same name already open is refused with its id (add options to it), as is one the owner chose an option for (decided); one they set aside is refused with their reason: never propose it again (but one set aside with its whole session, or withdrawn, may come round in another). Its sessionId (start_session; omit it while exactly one session is open) must be an open session, else it is refused (404 unknown, 409 one the owner set aside or finished, or an empty session past the open-session cap). A one-off ask may skip this call: suggest_garment's needName creates the need with its first product. Answers the need's id.`,
    input: z
      .object({
        name: needNameInput().optional(),
        lookingForId: lookingForIdInput().optional(),
        budget: needBudgetInput().optional(),
        note: needNoteInput().optional(),
        sessionId: sessionIdInput(),
      })
      .refine(
        (need) => need.name !== undefined || need.lookingForId !== undefined,
        { path: ['name'], message: 'Give name or lookingForId' },
      )
      .refine(
        (need) => need.lookingForId === undefined || need.budget === undefined,
        { path: ['budget'], message: PIECE_BUDGET },
      ),
    writes: true,
    idempotent: false,
    async run({ name, lookingForId, budget, note, sessionId }, ctx) {
      const session = await sessionFor(ctx, sessionId);
      const id = await createNeed(deps(ctx), actorOf(ctx), {
        name,
        budget: storedBudget(budget),
        note: note ?? null,
        tokenId: ctx.tokenId,
        sessionId: session.id,
        lookingForId,
      });
      return { id, ...defaultedSessionOut(session) };
    },
  }),

  defineTool({
    name: 'update_need',
    title: 'Correct a need',
    description:
      "WRITES: corrects an open need of yours: its name, its budget or its note (give only what changes; null clears the budget or the note; a budget for a need with lookingForId is refused: it is the piece's, set by update_garment's lookingForBudget). Its options stay. Prefer it to withdrawing a need and creating another: the owner keeps one card. A name another need holds (open, chosen, or set aside by the owner) is refused as create_option_group's is; a need the owner decided (chosen, bought, set aside) or you withdrew is refused. Answers the need as it stands.",
    input: z
      .object({
        needId: rowId().describe('The need, from list_suggestions.'),
        name: needNameInput().optional(),
        budget: needBudgetInput().nullable().optional(),
        note: needNoteInput().nullable().optional(),
      })
      .refine(
        (args) =>
          args.name !== undefined ||
          args.budget !== undefined ||
          args.note !== undefined,
        { message: 'Give name, budget or note' },
      ),
    writes: true,
    // The same changes again answer the same need.
    idempotent: true,
    async run({ needId, name, budget, note }, ctx) {
      const need = await updateNeed(
        deps(ctx),
        actorOf(ctx),
        needId,
        {
          ...(name !== undefined && { name }),
          ...(budget !== undefined && {
            budget: budget === null ? null : budget.toFixed(2),
          }),
          ...(note !== undefined && { note }),
        },
        ctx.tokenId,
      );
      return needOut(need);
    },
  }),

  defineTool({
    name: 'withdraw_suggestion',
    title: 'Withdraw a suggestion',
    description:
      "WRITES: takes back one of your suggestions the owner has not decided yet, because it was superseded or a mistake: a need (`needId`, with its open options) or one option (`garmentId`). Your proposed outfits holding an option it withdraws are withdrawn with it. Nothing is deleted: the owner sees it withdrawn by you and may Undo it. To start a whole session over, use withdraw_session; to correct a need's name, budget or note, update_need. It teaches nothing and is no 'never again': you may suggest the product or need later, and it never appears in get_suggestion_feedback. Refused (409) once the owner chose, bought or set it aside, or it is withdrawn already; never withdraw to tidy away what the owner turned down. Answers the need, the options withdrawn and the outfits withdrawn with them.",
    input: z
      .object({
        needId: rowId().optional().describe('A need, from list_suggestions.'),
        garmentId: rowId()
          .optional()
          .describe('One option, from list_suggestions.'),
      })
      .refine(
        (args) =>
          (args.needId === undefined) !== (args.garmentId === undefined),
        { message: 'Give needId or garmentId, not both' },
      ),
    writes: true,
    // A second call finds it withdrawn: a 409, nothing written.
    idempotent: false,
    async run({ needId, garmentId }, ctx) {
      const withdrawn = await withdrawSuggestion(
        deps(ctx),
        actorOf(ctx),
        needId === undefined
          ? {
              kind: 'withdraw-pick',
              garmentId: garmentId!,
              tokenId: ctx.tokenId,
            }
          : { kind: 'withdraw-group', groupId: needId, tokenId: ctx.tokenId },
      );
      return {
        needId: withdrawn.needId,
        withdrawn: withdrawn.withdrawn,
        outfits: withdrawn.outfits,
      };
    },
  }),

  defineTool({
    name: 'suggest_garment',
    title: 'Suggest products for a need',
    description: `WRITES: fetches a product page and adds it to the owner's wishlist as your option for a need. The need: groupId (create_option_group), needName, or lookingForId, a piece the owner looks for (your open need for it as it stands, needReused: your budget and needNote unused; else a new one with them). The session: sessionId, sessionTitle (that open session, else a new one with sessionBrief), or neither while one session you started is open. Refused: a need decided or holding ${MAX_OPTIONS_PER_GROUP} open options, a sessionId not the need's, or past unless the need is open, a product you suggested before, above all one set aside, an image url without sourceUrl. Details go in update_garment's fields, never the note. ${MCP_LINK_IMPORT_LIMIT.max} link imports a minute: a spent minute is waited out once, else rate_limited: after retryAfterSeconds resend the same options (one added answers existing). Up to ${OPTIONS_PER_CALL} at once in options, answered by index. Answers ${CONFLICTS_DESCRIPTION}.`,
    input: SuggestOptionFields.partial()
      .extend({
        options: z
          .array(SuggestOptionInput)
          .min(1)
          .max(OPTIONS_PER_CALL)
          .optional()
          .describe(
            `Several products, up to ${OPTIONS_PER_CALL}, each with one product's fields; given instead of them.`,
          ),
      })
      // One object, not a union: MCP clients refuse a top-level union schema.
      .superRefine(({ options, ...one }, check) => {
        if (options !== undefined) {
          if (Object.values(one).some((value) => value !== undefined)) {
            check.addIssue({
              code: 'custom',
              path: ['options'],
              message:
                'Give one product’s fields or options, not both: each option has its own.',
            });
          }
          return;
        }
        if (one.url === undefined) {
          check.addIssue({
            code: 'custom',
            path: ['url'],
            message: 'Give url (one product) or options (several).',
          });
        }
        for (const { path, message } of productPlacementIssues(one)) {
          check.addIssue({ code: 'custom', path: [path], message });
        }
      }),
    writes: true,
    // One product suggested before is refused; `options` answers it
    // `existing` (#1442).
    idempotent: false,
    openWorld: true,
    async run({ options, url, ...one }, ctx) {
      if (options !== undefined) return suggestOptions(ctx, options);
      // The refinement lets no call through without one.
      if (url === undefined) {
        throw new Error('suggest_garment called without a product');
      }
      return suggestOneOption(ctx, { ...one, url });
    },
  }),

  defineTool({
    name: 'suggest_outfit',
    title: 'Suggest an outfit',
    description: `WRITES: proposes an outfit to the owner (their Outfits tab): closet garments and your open options or wishlist items, in the order worn (outer layer to accessories); closet-only is welcome. outfitId revises yours instead. Refused, writing nothing: an outfit of the owner's own, one they declined or you proposed in another session, an option set aside, a sessionId not open (omit it while one session you started is open) or an empty one past the open-session cap; one proposed already in this session is answered (alreadyProposed). dryRun: true writes nothing and needs no room: wouldPropose, refusal, the outfit scored as an outfit_ideas idea for date and occasion (fits, problems, brokenRules, coloursGo), away (pieces lent or at repair) and conflicts for pieces still to buy (warnings only). ifFits: true proposes only when those checks would go ahead and break no rule or clash, fitting a given date's weather (today: nothing away) and occasion's formality (proposed says which); else it answers them, writing nothing.`,
    input: z
      .object({
        garmentIds: z
          .array(rowId())
          .min(2)
          .max(OUTFIT_GARMENTS_MAX)
          .describe('The garments, in the order the outfit lists them.'),
        note: z
          .string()
          .trim()
          .min(1)
          .max(PICK_NOTE_MAX)
          .optional()
          .describe('One line: why it works and when to wear it.'),
        name: z.string().trim().min(1).max(OUTFIT_NAME_MAX).optional(),
        sessionId: sessionIdInput(),
        outfitId: rowId()
          .optional()
          .describe(
            'Revise this proposal of yours in place (one sent back, needing a replacement or still proposed): garmentIds and note are its new content, an omitted name stays. Omit sessionId.',
          ),
        dryRun: z
          .boolean()
          .optional()
          .describe(
            'Check and score the outfit without proposing it: nothing is written.',
          ),
        ifFits: z
          .boolean()
          .optional()
          .describe(
            'Check and score the outfit as dryRun does, then propose it only if the checks pass.',
          ),
        date: isoDate()
          .optional()
          .describe(
            'With dryRun or ifFits: the day it is scored for, YYYY-MM-DD. Omit for today.',
          ),
        occasion: occasionInput,
      })
      // One object, not a union: MCP clients refuse a top-level union schema.
      .superRefine((args, check) => {
        const checks = args.dryRun === true || args.ifFits === true;
        if (args.dryRun === true && args.ifFits === true) {
          check.addIssue({
            code: 'custom',
            path: ['ifFits'],
            message:
              'Give dryRun (check only) or ifFits (check, then propose), not both.',
          });
        }
        if (
          !checks &&
          (args.date !== undefined || args.occasion !== undefined)
        ) {
          check.addIssue({
            code: 'custom',
            path: ['dryRun'],
            message:
              'date and occasion score the checks: give dryRun or ifFits: true.',
          });
        }
      }),
    writes: true,
    // A retry answers the outfit it proposed (alreadyProposed).
    idempotent: true,
    async run(
      {
        garmentIds,
        note,
        name,
        sessionId,
        outfitId,
        dryRun,
        ifFits,
        date,
        occasion,
      },
      ctx,
    ) {
      // A revision stays in its outfit's session, so none is defaulted.
      const session =
        outfitId === undefined ? await sessionFor(ctx, sessionId) : undefined;
      const told = session && defaultedSessionOut(session);
      const place: ProposalPlace = session
        ? { sessionId: session.id }
        : { outfitId: outfitId!, sessionId };
      const check = {
        ...place,
        garmentIds,
        date,
        occasion: occasion ?? DEFAULT_OCCASION,
      };
      const proposal = {
        ...place,
        garmentIds,
        name: name ?? null,
        note: note ?? null,
      };
      if (dryRun) {
        return { dryRun: true, ...(await checkOutfit(ctx, check)), ...told };
      }
      const answer = ifFits
        ? await proposeIfFits(
            ctx,
            check,
            {
              date: date !== undefined,
              today: date === todayIn(ctx.timeZone, new Date()),
              occasion: occasion !== undefined,
            },
            proposal,
          )
        : await proposeOutfitOut(ctx, proposal);
      return { ...answer, ...told };
    },
  }),
  defineTool({
    name: 'finish_round',
    title: 'Finish a round of suggestions',
    description: `WRITES: ends a styling session's round (sessionId; omit it while exactly one session is open), once per session you worked on, at the end: one card on the owner's Today (what you brought since its last round, undecided) and one notification. feedbackUntil is the \`until\` of this conversation's unscoped get_suggestion_feedback or get_styling_context (omitted: the last one you were given; feedbackRead says whether one was): what it told you is not told again. questions (at most ${SESSION_QUESTIONS_MAX}) are what you need the owner to tell you, kept even if the round brings nothing else; answers come back through list_agent_requests. On a session holding nothing yet they count against the open-session cap; a session the owner left takes none. A retry answers the stored round (repeated: true). Nothing new and no questions: no round (round: null), and feedbackUntil still ends what you read. A round left open closes itself ${QUIET_PERIOD_MS / 60_000} minutes after your last suggestion, without a summary, your feedback told again.`,
    input: z.object({
      sessionId: sessionIdInput(),
      summary: z
        .string()
        .trim()
        .min(1)
        .max(ROUND_SUMMARY_MAX)
        .optional()
        .describe(
          'One line on the owner’s card for what this round brings: "Autumn layers for the office".',
        ),
      questions: z
        .array(z.string().trim().min(1).max(SESSION_QUESTION_MAX))
        .min(1)
        .max(SESSION_QUESTIONS_MAX)
        .optional()
        .describe(
          'What you need the owner to tell you before the next round: "Wool or cotton for the office?".',
        ),
      feedbackUntil: z.iso
        .datetime({ offset: true })
        .optional()
        .describe(
          'The `until` of your get_suggestion_feedback (or get_styling_context’s feedback) in this conversation. Omit it to use the one you were last given.',
        ),
    }),
    writes: true,
    idempotent: false,
    async run({ sessionId, summary, questions, feedbackUntil }, ctx) {
      // Given, it wins; else the `until` this token was last served (#1490).
      const until = feedbackUntil ?? ctx.feedbackServed.last();
      const session = await sessionFor(ctx, sessionId);
      const told = defaultedSessionOut(session);
      const finished = await finishAgentRound(
        deps(ctx),
        actorOf(ctx),
        session.id,
        {
          tokenId: ctx.tokenId,
          summary: summary ?? null,
          questions: questions ?? null,
          feedbackUntil: until ?? null,
        },
      );
      if (!finished.ok) {
        return { round: null, feedbackRead: until !== undefined, ...told };
      }
      // A retry's round was notified when it was stored.
      const [notified] = finished.repeated
        ? [0]
        : await notifyRounds(ctx.push, ctx.webLogger, [
            { ...finished, ownerId: ctx.userId },
          ]);
      return {
        round: {
          id: finished.id,
          outfits: finished.outfits,
          pieces: finished.pieces,
          questions: finished.questions,
          repeated: finished.repeated,
        },
        notified,
        feedbackRead: until !== undefined,
        ...told,
      };
    },
  }),
];
