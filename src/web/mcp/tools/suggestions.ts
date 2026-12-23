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
} from '../../../wardrobe/suggestions';
import { describeError } from '../../errors';
import { type IsoDate, todayIn } from '../../../calendar-date';
import { DEFAULT_OCCASION, type Occasion } from '../../../wardrobe/occasions';
import { dryRunProposal, proposeOutfitTo } from '../../outfits/outfit-actions';
import { type AgentOutfit, agentOutfitsSql } from '../../outfits/proposals';
import { OUTFIT_GARMENTS_MAX, OUTFIT_NAME_MAX } from '../../outfits/queries';
import { MCP_LINK_IMPORT_LIMIT } from '../../security/rate-limit';
import type { Actor } from '../../sharing/access';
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
import { readSuggestionFeedback } from '../../wishlist/feedback';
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
  addGarmentFromLink,
  CallAbandoned,
  LinkOverrideInput,
  spendLinkImport,
} from './link-import';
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
  return { ...needOut(need), sessionId: need.sessionId };
}

/**
 * What the owner set aside of the agent's: needs, and options of needs
 * (their own wishlist items set aside are theirs, not the agent's to hear
 * of). Each with the reason and the owner's note. The agent's own
 * withdrawals are withdrawnOut's.
 */
function setAsideOut(rows: readonly SetAsideRow[]) {
  return {
    needs: rows.flatMap((row) =>
      row.kind === 'need'
        ? [
            {
              ...inboxNeedOut(row.need),
              reason: row.need.dismissedReason,
              ownerNote: row.need.ownerNote,
            },
          ]
        : [],
    ),
    options: rows.flatMap((row) =>
      row.kind === 'pick' && row.need && 'dismissedNote' in row.pick
        ? [
            {
              id: row.pick.id,
              name: row.pick.name,
              sourceUrl: row.pick.sourceUrl,
              needId: row.need.id,
              sessionId: row.need.sessionId,
              reason: row.pick.dismissedReason,
              note: row.pick.dismissedNote,
            },
          ]
        : [],
    ),
  };
}

/**
 * What the agent withdrew and the owner has not undone (#1358): needs, and
 * options (of an open need, or none); a withdrawn need's options come back
 * with it, so they are not listed apart.
 */
function withdrawnOut(rows: readonly SetAsideRow[]) {
  return {
    needs: rows.flatMap((row) =>
      row.kind === 'need' ? [inboxNeedOut(row.need)] : [],
    ),
    options: rows.flatMap((row) =>
      row.kind === 'pick'
        ? [
            {
              id: row.pick.id,
              name: row.pick.name,
              sourceUrl: row.pick.sourceUrl,
              needId: row.need?.id ?? null,
              // A lone (legacy) suggestion is in no session.
              sessionId: row.need?.sessionId ?? null,
            },
          ]
        : [],
    ),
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

/** A need's budget as the writers store it: per piece, '300.00'; null for none. */
const storedBudget = (budget: number | undefined) =>
  budget === undefined ? null : budget.toFixed(2);

/**
 * One product suggest_garment takes: the call's own fields, or one of its
 * `options` (#1442). Its need and session each by id or by name (#1490):
 * optional fields and a one-of check (productPlacementIssues), never a
 * union, which MCP clients refuse.
 */
const SuggestOptionFields = z.object({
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
  budget: needBudgetInput()
    .optional()
    .describe(
      'With needName, a new need’s budget: the most one should cost, in US dollars.',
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
});

/** A product as the agent names it: its need and session by id or by name. */
type SuggestInput = z.output<typeof SuggestOptionFields>;

/** A product placed (placeOption): its need's and session's ids. */
type SuggestOption = Omit<
  SuggestInput,
  | 'groupId'
  | 'needName'
  | 'budget'
  | 'needNote'
  | 'sessionId'
  | 'sessionTitle'
  | 'sessionBrief'
> & { groupId: number; sessionId: number };

/**
 * A product's one-of checks (#1490): its need by groupId or needName,
 * exactly one; its session by sessionId or sessionTitle, at most one
 * (neither: the only open session); a new need's and session's words only
 * beside the name that creates them.
 */
function productPlacementIssues(
  product: Partial<SuggestInput>,
): { path: string; message: string }[] {
  const given = (value: unknown) => value !== undefined;
  const issues: { path: string; message: string }[] = [];
  if (given(product.groupId) === given(product.needName)) {
    issues.push({
      path: 'groupId',
      message: given(product.groupId)
        ? 'Give groupId or needName, not both.'
        : 'Give the need: groupId (from create_option_group) or needName.',
    });
  }
  if (
    !given(product.needName) &&
    (given(product.budget) || given(product.needNote))
  ) {
    issues.push({
      path: 'needName',
      message:
        'budget and needNote describe a new need: give them with needName (update_need corrects one).',
    });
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
            })
          ).id,
          defaulted: undefined,
        };
  const out: PlacementOut = { ...defaultedSessionOut(session) };
  if (groupId !== undefined) {
    return { option: { ...product, groupId, sessionId: session.id }, out };
  }
  // productPlacementIssues lets no product through without one of them.
  if (needName === undefined) {
    throw new Error('suggest_garment called without a need');
  }
  const need = await needNamed(deps(ctx), actor, {
    name: needName,
    budget: storedBudget(budget),
    note: needNote ?? null,
    tokenId: ctx.tokenId,
    sessionId: session.id,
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

/**
 * One option's link import (suggest_garment's one product, and each of its
 * `options`): the fetch spent from the budget, then the garment on the
 * wishlist marked as the pick in its own transaction, then its op line.
 * The caller has judged the need's room first, so a refused option spends
 * neither the budget nor a fetch.
 */
async function addSuggestedOption(
  ctx: ToolContext,
  actor: Actor,
  option: SuggestOption,
) {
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
  await spendLinkImport(ctx);
  const provenance = {
    tokenId: ctx.tokenId,
    groupId,
    note: note ?? null,
    rank: rank ?? null,
  };
  const saved = await addGarmentFromLink(
    ctx,
    { ownerId: ctx.userId, isOwner: true },
    {
      url,
      destination: 'wishlist',
      changes: { ...detailsChanges(details), sourceUrl },
      photoUrl,
    },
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
}

type OptionAnswer = PlacementOut &
  (
    | { index: number; status: 'created' | 'existing'; garmentId: number }
    | { index: number; status: 'refused' | 'rate_limited'; error: string }
  );

/** The option the budget ran out on: its answer, and the seconds until the window ends. */
interface RateLimited {
  answer: OptionAnswer;
  error: string;
  retryAfterSeconds: number;
}

/**
 * One of suggest_garment's `options` tried: placed (placeOption), then
 * `existing` before any spend (openPickOrRoom), else the one-product path. A 4xx refusal is this
 * option's answer, a 429 the budget's end; a 5xx or an unexpected error is
 * thrown, ending the call.
 */
async function tryOption(
  ctx: ToolContext,
  actor: Actor,
  index: number,
  input: SuggestInput,
): Promise<OptionAnswer | RateLimited> {
  // What a placement told is answered even when the option then fails.
  let out: PlacementOut = {};
  try {
    const placed = await placeOption(ctx, actor, input);
    const { option } = placed;
    out = placed.out;
    const open = await openPickOrRoom(
      ctx.db,
      actor,
      option.groupId,
      productOf(option),
      option.sessionId,
    );
    if (open) return { index, status: 'existing', garmentId: open.id, ...out };
    const saved = await addSuggestedOption(ctx, actor, option);
    return { index, status: 'created', garmentId: saved.id, ...out };
  } catch (error) {
    const { status, message, retryAfterSeconds, unexpected } =
      describeError(error);
    // The client gone, nothing more is placed: the rest are not tried.
    if (unexpected || status >= 500 || error instanceof CallAbandoned) {
      throw error;
    }
    if (status !== 429) {
      return { index, status: 'refused', error: message, ...out };
    }
    return {
      answer: { index, status: 'rate_limited', error: message, ...out },
      error: message,
      retryAfterSeconds:
        retryAfterSeconds ?? MCP_LINK_IMPORT_LIMIT.timeWindow / 1000,
    };
  }
}

/**
 * suggest_garment's `options` (#1442): each the one-product path, one after
 * another, each in its own transaction, answered by its index. Idempotent:
 * an option already open in its need answers `existing` before any fetch,
 * so a retry after a partial round completes it without duplicates. A
 * refusal is that option's alone; once the link-import budget is spent the
 * rest are `rate_limited` untried, with the seconds until its window ends.
 * A 5xx or an unexpected error ends the call as the one-product form's
 * would: what committed before it stays, and the retry finds it.
 */
async function suggestOptions(
  ctx: ToolContext,
  options: readonly SuggestInput[],
) {
  const actor = actorOf(ctx);
  const answers: OptionAnswer[] = [];
  let limited: RateLimited | undefined;
  for (const [index, option] of options.entries()) {
    if (limited) {
      // Untried: only the refusal, not the placement the spent one told.
      answers.push({ index, status: 'rate_limited', error: limited.error });
      continue;
    }
    const tried = await tryOption(ctx, actor, index, option);
    if ('answer' in tried) limited = tried;
    answers.push('answer' in tried ? tried.answer : tried);
  }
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
  const saved = await addSuggestedOption(ctx, actor, option);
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

/**
 * list_suggestions' answer from the inbox's read (readInbox) and the
 * Outfits tab's agent outfits (agentOutfitsSql): get_styling_context's
 * suggestions too (tools/styling-context.ts).
 */
export function suggestionsOut(
  inbox: Awaited<ReturnType<typeof readInbox>>,
  outfits: readonly AgentOutfit[],
) {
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
    setAside: setAsideOut(inbox.setAside),
    withdrawn: withdrawnOut(inbox.withdrawn),
    sessionSetAside: inbox.sessionSetAside.map(inboxNeedOut),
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
        setAside: piece.setAside,
      })),
    })),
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
 * suggest_outfit with dryRun (#1476): dryRunProposal's checks and the Ideas
 * tab's score, answered as suggest_outfits answers an idea (dayOut,
 * ideaOut). A refusal is part of the answer, never the tool error.
 */
async function dryRunOutfit(
  ctx: ToolContext,
  input: {
    garmentIds: number[];
    sessionId: number;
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
    dryRun: true,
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
    conflicts: conflicts.map((piece) => ({
      garmentId: piece.garmentId,
      conflicts: conflictsOut(piece.conflicts),
    })),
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
  const feedback = await readSuggestionFeedback(ctx.db, {
    ownerId: ctx.userId,
    tokenId: ctx.tokenId,
    all,
    sessionId,
  });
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
      'What you have suggested to the owner and where each stands, as their Wishlist inbox and Outfits tab show it: `needs` open with their options (each with the outfits it unlocks with the owner\'s closet, `unlocks`, a number or "50+"; the owner sees options sorted by it), `readyToBuy` (needs the owner chose an option for, not bought yet), `stillLooking` (open needs with no open option: give them options), `setAside` (needs and options the owner turned down, with the reason and their note: never propose them again), `withdrawn` (needs and options you took back with withdraw_suggestion, or with their whole session with withdraw_session, and the owner has not restored: no signal, you may propose them again), `sessionSetAside` (needs the owner set aside with their whole session: "not this batch", no signal about each, so you may propose them again in another session), and your outfits (`outfits`: proposed, loved, or declined with a reason, `session_set_aside` when with its whole session and `withdrawn` when you withdrew it (withdraw_session, or a piece of it with withdraw_suggestion), both of which you may propose again; pieces set aside make an outfit need a replacement). Every need, option and outfit names its styling session (`sessionId`); `sessionId` given, only that session\'s. Needs settled by a purchase have left the inbox: get_suggestion_feedback tells of them.',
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
        selectScalars(ctx.db, {
          outfits: agentOutfitsSql(ctx.userId, sessionId),
        }),
      ]);
      const answer = suggestionsOut(inbox, read.outfits);
      if (staleAfterDays === undefined) return answer;
      return { ...answer, stale: staleOptionsOut(inbox, staleAfterDays) };
    },
  }),

  defineTool({
    name: 'get_suggestion_feedback',
    title: 'Get the owner’s feedback on your suggestions',
    description:
      'What the owner decided about your suggestions since your last round ended (before your first: everything): `needs` decided (chosen an option, bought, or set aside with a reason and their note), `picksSetAside` (options turned down: the reason, too_pricey, colour, style, already_have, fit_size or not_now, and their note; chose_another when they chose a sibling; returned after buying), `purchases` (with the price paid; `different: true` when they bought something else for the need), `outfits` (your outfits they loved, sent back with Change this (`reaction: revise`, their `ownerNote` saying what to change: propose the changed outfit with suggest_outfit), declined with a reason, or undid), `wears`: every bought suggestion with how often it has been worn, on every call, and `housekeeping`: your propose_housekeeping proposals the owner confirmed (each garment’s outcome: done archived, unticked kept, not_in_closet or not_on_wishlist no longer where you found it), dismissed (with their `dismissReason`) or let expire; never propose a kept garment again soon. Read it first in every conversation and act on every reason. It changes nothing: what it tells stays new until you end a round with finish_round and this answer’s `until` (a few seconds behind the read, so nothing committed meanwhile is missed), so an answer lost on the way is told again. Every item names its styling session (`sessionId`). `sessionId` given, only that session’s, and `until` is null: what is new is tracked across all your sessions, so only an unscoped read’s `until` ends what you read. An item may be told twice; its id says which. `all: true` answers everything.',
    input: z.object({
      all: z
        .boolean()
        .optional()
        .describe('Everything, not only what is new since your last round.'),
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
    input: z.object({
      name: needNameInput(),
      budget: needBudgetInput().optional(),
      note: needNoteInput().optional(),
      sessionId: sessionIdInput(),
    }),
    writes: true,
    idempotent: false,
    async run({ name, budget, note, sessionId }, ctx) {
      const session = await sessionFor(ctx, sessionId);
      const id = await createNeed(deps(ctx), actorOf(ctx), {
        name,
        budget: storedBudget(budget),
        note: note ?? null,
        tokenId: ctx.tokenId,
        sessionId: session.id,
      });
      return { id, ...defaultedSessionOut(session) };
    },
  }),

  defineTool({
    name: 'update_need',
    title: 'Correct a need',
    description:
      "WRITES: corrects an open need of yours: its name, its budget or its note (give only what changes; null clears the budget or the note). Its options stay. Prefer it to withdrawing a need and creating another: the owner keeps one card. A name another need holds (open, chosen, or set aside by the owner) is refused as create_option_group's is; a need the owner decided (chosen, bought, set aside) or you withdrew is refused. Answers the need as it stands.",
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
      "WRITES: takes back one of your suggestions the owner has not decided yet, because it was superseded or a mistake: a need (`needId`, with its open options) or one option (`garmentId`, of an open need, or a lone one). Your proposed outfits (suggest_outfit) that hold an option it withdraws are withdrawn with it, so none points at what you took back; the owner's Undo brings them back too. Nothing is deleted: the owner sees it withdrawn by you, apart from what they set aside, and may Undo it. To start a whole session over, use withdraw_session instead of withdrawing need by need. It teaches nothing and is not feedback: it is no 'never again', so you may suggest the product or the need later, and it never appears in get_suggestion_feedback. To correct a need's name, budget or note use update_need instead of withdrawing and recreating it. Refused (409) once the owner chose, bought or set it aside, or it is withdrawn already; never withdraw to tidy away what the owner turned down. Answers the need, the options withdrawn and the outfits withdrawn with them.",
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
    description: `WRITES: fetches a product page, as add_garment_from_link does, and adds it to the owner's wishlist as one of your options for a need, with your note and rank, shown on its card. Always on the wishlist: buying is the owner's. The need is groupId (create_option_group) or needName: your open need of that name, else a new one (budget and needNote describe it), so a one-off ask needs no create_option_group. The session is sessionId, or sessionTitle (the open session of that title, else a new one, sessionBrief its brief), or neither while exactly one session you started is open (the answer's defaultedSession names it): a first product with needName and sessionTitle needs no start_session either; the answer names both ids. A needName that names your open need adds to it as it stands: the answer's needReused gives its budget and note, and a budget or needNote you gave is not taken (update_need changes them). Refused before the fetch: a need not open (decided) or holding ${MAX_OPTIONS_PER_GROUP} open options, a product you suggested before (the same link, tracking parameters aside), above all one the owner set aside, and a sessionId that is not open or is not the need's session (an option is always its need's). Every detail update_garment takes may be given over the page's (null clears what the page gave): give the listed price and its currency (a sale's regular price too), the size to buy (get_sizes has the owner's size per brand), materials, warmth, formality, retailer, style code, the maker's colour name, size fit, rating and review count in their fields, never in the note. \`sourceUrl\` keeps another product link than \`url\` (the one judged for "suggested before"; required when \`url\` links an image, which is refused after the fetch with nothing saved) and \`photoUrl\` another photo than the page's first (prefer a product-only shot: a flat-lay or ghost mannequin). Rate limited with the link imports, ${MCP_LINK_IMPORT_LIMIT.max} a minute: a call that finds the minute spent waits for the next one and goes ahead when it begins within 30 seconds and no other call of yours is waiting; otherwise it answers rate_limited with retryAfterSeconds. A shop that refuses automated fetches answers \`blocked-by-site\` (it will again): suggest the product with create_garment, destination \`suggestion\`, from its link and the details you read, or from another retailer. Several products at once: \`options\`, up to ${OPTIONS_PER_CALL}, each with one product's fields (its own url, need and session), and nothing beside it. They are added one by one and answered as \`options\` by \`index\`: \`created\` or \`existing\` with its \`garmentId\`, \`refused\` with its \`error\` (the others still go ahead), or \`rate_limited\` when the next minute was spent too (by other calls alongside), the rest left untried, with \`retryAfterSeconds\`. Then wait that long and send the same \`options\` again: an option already open in its need (by its link) answers \`existing\` without a fetch, so nothing is added twice. The garment saved (each option in place, \`created\` or \`existing\`) answers \`conflicts\`: ${CONFLICTS_DESCRIPTION}`,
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
    description: `WRITES: proposes an outfit to the owner, shown first on their Outfits tab with your note: closet garments and your open options (or the owner's own wishlist items), in the order worn (outer layer, top, bottom, shoes, accessories reads best). An outfit of only closet garments is welcome too. The owner loves it, saves it, or declines it with a reason; it is never planned or worn until every piece is bought. The same garments as an outfit you proposed already in this session answer it (alreadyProposed, nothing written), and in another session are refused naming that session, where it stays; as an outfit of the owner's own, or one they declined, are refused; one set aside with its whole session is proposed again, in this session. An option set aside cannot be in one. A sessionId that is not open (or an empty session past the open-session cap) is refused, writing nothing; omit it while exactly one session you started is open. dryRun: true writes nothing and refuses nothing: it answers whether the call would propose (wouldPropose), the refusal the real call would give (refusal, with its status), or the outfit it already is in this session (alreadyProposed), and scores the outfit as suggest_outfits scores an idea for date and occasion (today, all-day when omitted): its fit to the forecast and the occasion's formality, problems, fits, brokenRules (your outfit rules and clashes it breaks, in the app's words) and the garments it brings back into rotation, plus coloursGo (within the two accent colours and one patterned piece ideas keep), and conflicts: each piece still to buy (an option or wishlist item; closet garments are never judged) whose constraints warn, by garmentId, with its conflicts (${CONFLICTS_DESCRIPTION}). A dry run needs no room in the session, only an open one of yours; date and occasion are for a dry run only.`,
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
        dryRun: z
          .boolean()
          .optional()
          .describe(
            'Check and score the outfit without proposing it: nothing is written.',
          ),
        date: isoDate()
          .optional()
          .describe(
            'A dry run: the day it is scored for, YYYY-MM-DD. Omit for today.',
          ),
        occasion: occasionInput,
      })
      // One object, not a union: MCP clients refuse a top-level union schema.
      .refine(
        (args) =>
          args.dryRun === true ||
          (args.date === undefined && args.occasion === undefined),
        {
          path: ['dryRun'],
          message: 'date and occasion score a dry run: give dryRun: true.',
        },
      ),
    writes: true,
    // A retry answers the outfit it proposed (alreadyProposed).
    idempotent: true,
    async run(
      { garmentIds, note, name, sessionId, dryRun, date, occasion },
      ctx,
    ) {
      const session = await sessionFor(ctx, sessionId);
      const told = defaultedSessionOut(session);
      if (dryRun) {
        return {
          ...(await dryRunOutfit(ctx, {
            garmentIds,
            sessionId: session.id,
            date,
            occasion: occasion ?? DEFAULT_OCCASION,
          })),
          ...told,
        };
      }
      const proposed = await proposeOutfitTo(
        deps(ctx),
        actorOf(ctx),
        { garmentIds, name: name ?? null },
        { tokenId: ctx.tokenId, note: note ?? null, sessionId: session.id },
      );
      if ('alreadyProposed' in proposed) {
        return {
          id: proposed.id,
          alreadyProposed: proposed.alreadyProposed,
          ...told,
        };
      }
      return { id: proposed.id, ...told };
    },
  }),
  defineTool({
    name: 'finish_round',
    title: 'Finish a round of suggestions',
    description: `WRITES: ends a styling session's round of suggestions (sessionId; omit it while exactly one session is open), once per session you worked on, at the end of a conversation. The owner gets one card on Today ("<your name>: 3 outfits, 7 pieces to consider", what you proposed and suggested in that session since its last round and they have not decided yet) and one notification on the devices where they turned rounds on. feedbackUntil is the \`until\` of this conversation's unscoped get_suggestion_feedback or get_styling_context (once, on any of the session rounds); omitted, the last one you were given is used: what it told you is then not told again (what it did not, a decision made since, still is). The answer's feedbackRead says whether one was used (none after a server restart: what you read is told again). questions, at most ${SESSION_QUESTIONS_MAX}, are what you need the owner to tell you before the next round; they are kept even when the round brings nothing else (ask before you suggest, or follow up on the owner's answers): the card and notification then say "2 questions for you", and the owner answers each on the session's page, which list_agent_requests then gives you as a request naming the question; on a session that holds nothing yet they count against the open-session cap, as its first need would, and a session the owner left takes none. The same questions again with nothing new answer the round already stored (repeated: true), so a retry is safe. With nothing new in the session since its last round and no questions there is no round, card or notification (round: null), and feedbackUntil still ends what you read. The answer's round counts what it brought: outfits, pieces and questions. summary is one line on the card, at most ${ROUND_SUMMARY_MAX} characters. A round you leave open is closed for you ${QUIET_PERIOD_MS / 60_000} minutes after your last suggestion or outfit in the session, with no summary and your feedback told again.`,
    input: z.object({
      sessionId: sessionIdInput(),
      summary: z
        .string()
        .trim()
        .min(1)
        .max(ROUND_SUMMARY_MAX)
        .optional()
        .describe(
          'One line on what this round brings: "Autumn layers for the office".',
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
