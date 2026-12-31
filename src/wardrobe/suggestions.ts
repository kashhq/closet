import { HOUSEHOLD_CURRENCY, toCents } from './money';

/**
 * A suggestion and its option group (the agent phase 1, #333; the design is
 * docs/plans/2026-10-05-muse-suggestions.md, section 3). A suggestion is a
 * wishlist garment with provenance (garment.suggested_at and the columns
 * beside it); an option group is one need holding its sibling suggestions
 * (option_group). Deciding between them is feedback to the agent, so
 * nothing here deletes: a turned-down pick or need is dismissed, with a
 * reason, and can be undone. Pure: decideSuggestion answers which rows
 * change, and the one writer (decide, src/web/wishlist/decisions.ts) holds
 * the owner lock, reads the group and its picks, asks it and writes that.
 *
 *   group      open ──choose / bought──▶ resolved
 *                │ ◀──── undo (chosen, not bought) / returned / dismiss chosen
 *                └──dismiss / withdraw / set-aside──▶ dismissed ──undo──▶ open
 *
 *   decision      what it takes                      what it writes
 *   choose        an open pick of an open group      group resolved by it; the
 *                                                    other open picks chose_another
 *   dismiss-pick  an open or chosen pick             the pick dismissed (the
 *                                                    owner's reason); a chosen one
 *                                                    reopens its group and restores
 *                                                    the siblings it set aside
 *   undo-pick     a pick dismissed (by the owner,    the pick open again
 *                 chose_another or withdrawn), its
 *                 group open with room (or none)
 *   dismiss-group an open group                      group dismissed (reason, note)
 *   undo-group    a dismissed group, or one resolved group open; a choice's
 *                 by a pick still on the wishlist    chose_another siblings, or a
 *                 (or by a garment deleted since)    withdrawal's picks, restored
 *   bought        a garment bought for the group     group resolved by it; every
 *                 (a pick, or "a different one",     other open pick chose_another;
 *                 then only of a need still to buy   a pick set aside is restored.
 *                 for: open, or its choice unbought) A pick bought once another
 *                                                    purchase settled the group:
 *                                                    only its own dismissal clears
 *                                                    When the need is for a piece the
 *                                                    owner is still looking for
 *                                                    (#1535), that piece is dismissed
 *                                                    `found` and the garment takes its
 *                                                    places (`swap`), whichever garment
 *                                                    of the need was bought
 *   returned      the group's bought garment         it dismissed `returned`; the
 *                                                    group open again, unless
 *                                                    another need holds its name
 *                                                    now (then it stays settled). A
 *                                                    `found` piece is looked for
 *                                                    again, unless the need stays
 *                                                    settled by another purchase; no
 *                                                    outfit is moved back
 *   kept          an owned garment dismissed         its dismissal clears; its need,
 *                 `returned`, restored to the        only while open, is resolved by
 *                 closet                             it as `bought` does (`found` and
 *                                                    `swap` too)
 *   look-again    a piece dismissed `found` (#1535)  its dismissal clears: looked for
 *                                                    again. Its need stays settled and
 *                                                    no outfit is moved back
 *   withdraw-pick an open pick of an open group, or  the pick dismissed `withdrawn`
 *                 an open lone suggestion (the       by the agent's token
 *                 agent's: superseded, mistaken)
 *   withdraw-group an open group (the agent's)       group dismissed `withdrawn` by
 *                                                    the token; its open picks
 *                                                    withdrawn at the same instant
 *   set-aside-group an open group (its session's     group dismissed
 *                  Set aside, transitionSession)     `session_set_aside`; its picks
 *                                                    untouched (hidden with it)
 *   undo-set-aside- a group dismissed                group open again; its open
 *     group        `session_set_aside` (its          picks show again
 *                  session's Undo)
 *   undo-withdrawn- a group withdrawn (its session's  group open again; the picks
 *     group        withdrawal's Undo, #1383)         withdrawn with it restored
 *
 * A need set aside or withdrawn comes back on its own only while its
 * session is open (needUndoIsOwners): one set aside with its session
 * comes back with its session's Undo (undo-set-aside-group), one withdrawn
 * with it (withdraw_session, #1383) with that Undo (undo-withdrawn-group),
 * so no open need sits in a session that is past. One the session's
 * Undo kept (a clash) sits in an open session, and is the
 * owner's own to undo then, clash checks still applying; it still teaches
 * nothing.
 *
 * Undo is the owner's for a withdrawal as for their own decision: undo-pick
 * restores a withdrawn pick into an open group, and undo-group on a
 * withdrawn group also restores the picks withdrawn with it. A withdrawal
 * is the agent's, and a session's Set aside the owner's "not this batch"
 * (#1359), so neither is feedback or "never again": the readers of the
 * owner's word (feedback.ts, the never-again checks) skip
 * NO_SIGNAL_REASONS. So the agent may reuse such a need's name or link,
 * and fill a need a pick left: an Undo is refused when it would repeat
 * what stands now (UndoClash): such a need whose name another need holds
 * (the name guard), a withdrawn pick, or an open pick of a need set aside
 * with its session, whose link another suggestion holds (the product
 * rule), or any pick into a need already full. Returned reopens a need
 * only while no other need holds its name (the purchase freed it), else
 * the need stays settled: the newer need stands for it.
 *
 * Refused on purpose: a purchase is never undone (Returned is its undo,
 * and `kept`, the archived garment's Restore, is Returned's),
 * and a pick is restored only into an open group (undo the group's
 * decision first), so no group is resolved while it shows open picks.
 */

export const OPTION_GROUP_STATUSES = ['open', 'resolved', 'dismissed'] as const;
export type OptionGroupStatus = (typeof OPTION_GROUP_STATUSES)[number];

/**
 * Why something was set aside: the owner's one tap (the first six), and
 * the app's own (chose_another: a sibling was chosen or bought; returned:
 * bought, then returned; withdrawn: the agent took back its own open
 * suggestion, #1358; session_set_aside: the owner set the need's whole
 * styling session aside, #1359, a need's only; found: a piece the owner was
 * looking for, #1535, whose need was settled by buying something, a
 * garment's only). Check constraints list NEED_DISMISS_REASONS on
 * option_group and PICK_DISMISS_REASONS on garment.
 */
export const DISMISS_REASONS = [
  'too_pricey',
  'colour',
  'style',
  'already_have',
  'fit_size',
  'not_now',
  'chose_another',
  'returned',
  'withdrawn',
  'session_set_aside',
  'found',
] as const;
export type DismissReason = (typeof DISMISS_REASONS)[number];

/**
 * The owner set a whole styling session aside (#1359, plan section 2.5):
 * its open needs and waiting outfits at the session's instant. "Not this
 * batch", never "never this item".
 */
export const SESSION_SET_ASIDE = 'session_set_aside';

/**
 * A piece the owner was looking for (#1535), dismissed because an option of
 * its need, or a different garment, was bought for it.
 */
export const FOUND = 'found';

/** A need's reasons (option_group_dismissed_reason_check): never `found`, a garment's. */
export const NEED_DISMISS_REASONS = DISMISS_REASONS.filter(
  (reason): reason is Exclude<DismissReason, typeof FOUND> => reason !== FOUND,
);

/**
 * A pick's reasons (garment_dismissed_reason_check): a session's Set
 * aside writes its needs and outfits, never their picks (a dismissed need
 * hides its open picks).
 */
export const PICK_DISMISS_REASONS = DISMISS_REASONS.filter(
  (reason): reason is Exclude<DismissReason, typeof SESSION_SET_ASIDE> =>
    reason !== SESSION_SET_ASIDE,
);
export type PickDismissReason = (typeof PICK_DISMISS_REASONS)[number];

/**
 * The no-signal reasons an outfit is set aside for (outfit_set_aside_from_
 * check): a withdrawal and a session's Set aside.
 */
export const OUTFIT_NO_SIGNAL_REASONS = [
  'withdrawn',
  SESSION_SET_ASIDE,
] as const satisfies readonly DismissReason[];

/**
 * The app's reasons that are not the owner's word: a withdrawal (the
 * agent's own act, #1358), a session's Set aside (the owner's "not
 * this batch", #1359) and a looked-for piece found (#1535: it was bought).
 * None is "never again" nor feedback, so every reader of the owner's word
 * skips them (ownersWord): the name guard, the product rule, a proposal's
 * declined refusal and get_suggestion_feedback.
 */
export const NO_SIGNAL_REASONS = [
  ...OUTFIT_NO_SIGNAL_REASONS,
  FOUND,
] as const satisfies readonly DismissReason[];
export type NoSignalReason = (typeof NO_SIGNAL_REASONS)[number];

/** The reasons the owner may give ("Not for me"). */
export const OWNER_DISMISS_REASONS = [
  'too_pricey',
  'colour',
  'style',
  'already_have',
  'fit_size',
  'not_now',
] as const satisfies readonly DismissReason[];
export type OwnerDismissReason = (typeof OWNER_DISMISS_REASONS)[number];

/**
 * The reasons the owner may give "Not for me" on one of the agent's outfits
 * (#335): an outfit has no size, so no fit_size.
 */
export const OUTFIT_DISMISS_REASONS = [
  'too_pricey',
  'colour',
  'style',
  'already_have',
  'not_now',
] as const satisfies readonly OwnerDismissReason[];
export type OutfitDismissReason = (typeof OUTFIT_DISMISS_REASONS)[number];

/**
 * What outfit.dismissed_reason holds (outfit_dismissed_reason_check): the
 * owner's reasons, and the app's that are no signal: a session's Set aside
 * (#1359) and a withdrawal (#1383: withdraw_session, or a piece of it
 * withdrawn).
 */
export const OUTFIT_SET_ASIDE_REASONS = [
  ...OUTFIT_DISMISS_REASONS,
  ...OUTFIT_NO_SIGNAL_REASONS,
] as const;
export type OutfitSetAsideReason = (typeof OUTFIT_SET_ASIDE_REASONS)[number];

/** The agent's options for one need: the most a group holds, ranked 1 to this. */
export const MAX_OPTIONS_PER_GROUP = 5;

/** A need's name ("A navy blazer"): a card's title. */
export const NEED_NAME_MAX = 120;
/** The agent's reasoning for a need, behind a tap on its screen. */
export const NEED_NOTE_MAX = 1000;
/** The agent's note on a pick: clamped under its card. */
export const PICK_NOTE_MAX = 240;

/** Whether a pick's price is within its need's budget per piece. */
export type BudgetFit = 'within' | 'over' | 'unknown';

/**
 * A pick's listed `price` in `currency` against `budget` per piece, which
 * is the household's: unknown when either is missing, and when the price
 * is in another currency (#1441: never converted).
 */
export function budgetFit(
  price: string | null,
  currency: string | null,
  budget: string | null,
): BudgetFit {
  if (price === null || budget === null) return 'unknown';
  if (currency !== HOUSEHOLD_CURRENCY) return 'unknown';
  return toCents(price) <= toCents(budget) ? 'within' : 'over';
}

/** Query parameters that say where a visitor came from, never which product. */
const TRACKING_PARAM =
  /^(utm_.*|gclid|fbclid|msclkid|srsltid|igshid|mc_cid|mc_eid|_ga|spm)$/i;

/** A mobile or www host is the shop's own: the same product either way. */
const HOST_PREFIX = /^(www|m)\./;

/** Amazon's path after the product (`/dp/B0…/ref=sr_1_3`): where the link was clicked. */
const AMAZON_REF = /(\/dp\/[^/]+)\/ref=[^/]*/i;

/**
 * What makes two product links the same product, for the agent's "never
 * propose again what was set aside" (#337: suggest_garment, matched by
 * URL): the scheme ignored (http is https), the host without `www.` or
 * `m.`, the path without Amazon's `/ref=` segment or a trailing slash, no
 * fragment, no tracking parameters, the others sorted. They stay: a shop
 * may name the colour or size in them. Undefined for a link that is not a
 * URL (a stored link the garment form took).
 */
export function productUrlKey(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const kept = [...parsed.searchParams]
    .filter(([name]) => !TRACKING_PARAM.test(name))
    .sort(([a, x], [b, y]) => a.localeCompare(b) || x.localeCompare(y));
  const query = new URLSearchParams(kept).toString();
  const host = parsed.host.replace(HOST_PREFIX, '');
  const path = parsed.pathname.replace(AMAZON_REF, '$1').replace(/\/+$/, '');
  return `${host}${path}${query ? `?${query}` : ''}`;
}

/** A group as the writer read it. */
export interface GroupState {
  status: OptionGroupStatus;
  resolvedGarmentId: number | null;
  /** Why it was dismissed; null unless dismissed. */
  dismissedReason: DismissReason | null;
  /** When it left `open` (the transaction's time); null while open. */
  decidedAt: Date | null;
  /** Its styling session is open (needUndoIsOwners). */
  sessionOpen: boolean;
  /** The piece the owner is looking for that the need is for (#1535), if any. */
  piece?: PieceState | null;
}

/** The piece a need is for (option_group.looking_for_garment_id) as read. */
export interface PieceState {
  id: number;
  /**
   * wanted: still looked for (on the wishlist, marked, not set aside);
   * found: dismissed `found` and still on the wishlist; other: bought,
   * unticked or set aside since, so nothing of the need's moves it.
   */
  state: 'wanted' | 'found' | 'other';
}

/** A garment of the group (its picks, and the one that resolved it) as read. */
export interface PickState {
  id: number;
  /** Still on the wishlist; false once bought (closet or archived). */
  wanted: boolean;
  dismissedAt: Date | null;
  dismissedReason: DismissReason | null;
}

/**
 * A decision names what it is about: a garment (whose group is the one it
 * is a pick of, or resolved), or, for a need's own decisions and "Bought a
 * different one" (a garment that is none of its picks), the group.
 */
export type SuggestionDecision =
  | { kind: 'choose'; garmentId: number }
  | {
      kind: 'dismiss-pick';
      garmentId: number;
      /** The owner's one tap ("Not for me"). */
      reason: OwnerDismissReason;
      note: string | null;
    }
  | { kind: 'undo-pick'; garmentId: number }
  | {
      kind: 'dismiss-group';
      groupId: number;
      reason: OwnerDismissReason;
      note: string | null;
    }
  | { kind: 'undo-group'; groupId: number }
  | {
      kind: 'bought';
      garmentId: number;
      /** For a different one: the group it was bought for. */
      groupId?: number;
    }
  | { kind: 'returned'; garmentId: number }
  /** A returned garment restored to the closet: it was not returned after all. */
  | { kind: 'kept'; garmentId: number }
  /** A found piece was not found after all (#1535): the wrong garment picked, or that one deleted. */
  | { kind: 'look-again'; garmentId: number }
  /** The agent takes back an open suggestion of its own, by `tokenId`. */
  | { kind: 'withdraw-pick'; garmentId: number; tokenId: number }
  | { kind: 'withdraw-group'; groupId: number; tokenId: number }
  /** Its whole session set aside by the owner, and undone (transitionSession, #1359). */
  | { kind: 'set-aside-group'; groupId: number }
  | { kind: 'undo-set-aside-group'; groupId: number }
  /** Withdrawn with its session (withdraw-group), back with that session's Undo (#1383). */
  | { kind: 'undo-withdrawn-group'; groupId: number };

/** The group's new state; `decided` stamps decided_at with the transaction's time, else clears it. */
interface GroupChange {
  status: OptionGroupStatus;
  resolvedGarmentId: number | null;
  decided: boolean;
  dismissedReason:
    | OwnerDismissReason
    | 'withdrawn'
    | typeof SESSION_SET_ASIDE
    | null;
  /** Written only by dismiss-group; undefined leaves the stored note. */
  ownerNote?: string | null;
  /** The withdrawing token, only on a withdrawal; any other change clears it. */
  withdrawnBy?: number;
}

interface Dismissal {
  garmentId: number;
  reason: PickDismissReason | null;
  note: string | null;
  /** The withdrawing token, only on a withdrawal. */
  withdrawnBy?: number;
}

/**
 * What the rest of the wardrobe holds that an Undo would repeat, read by
 * the writer for an undo alone (NO_CLASHES otherwise).
 */
export interface UndoClashes {
  /**
   * Another need stands in its place: one of its name (the name guard), or
   * one for the same looked-for piece (#1535: one standing need a piece).
   */
  nameTaken: boolean;
  /**
   * That need still stands (open, or its choice unbought), rather than
   * being one the owner set aside: what the owner's own Undo gives way to.
   */
  stands?: boolean;
  /** Picks whose link another suggestion or set-aside garment has now (the product rule). */
  repeated: ReadonlySet<number>;
}

export const NO_CLASHES: UndoClashes = {
  nameTaken: false,
  repeated: new Set(),
};

/**
 * Why an Undo is refused though its subject is where it applies: a 409
 * that says so, not a stale page.
 */
export type UndoClash = 'name-taken' | 'product-repeated' | 'need-full';

/** The garment is not one of the group's (or has no group to decide). */
const NOT_IN_GROUP = { ok: false, refusal: 'not-in-group' } as const;
/** The group or pick is not where the decision applies (a stale page, a double tap): a 409. */
const NOT_ALLOWED = { ok: false, refusal: 'not-allowed' } as const;

function clash(refusal: UndoClash) {
  return { ok: false, refusal } as const;
}
const NAME_TAKEN = clash('name-taken');
const PRODUCT_REPEATED = clash('product-repeated');

export type DecisionOutcome =
  | {
      ok: true;
      /** Undefined: the group stays as it is. */
      group: GroupChange | undefined;
      dismiss: Dismissal[];
      /** Picks open again (their dismissal cleared), or a found piece looked for again. */
      restore: number[];
      /**
       * A purchase found the piece the need is for: garment `to` takes
       * piece `from`'s outfit slots and capsules (movePlaces), in the
       * decision's own transaction.
       */
      swap?: { from: number; to: number };
    }
  | typeof NOT_IN_GROUP
  | typeof NOT_ALLOWED
  | ReturnType<typeof clash>;

const REOPENED: GroupChange = {
  status: 'open',
  resolvedGarmentId: null,
  decided: false,
  dismissedReason: null,
};

/**
 * A need still to buy for: open, or chosen and the chosen pick not bought
 * yet. "Bought a different one" takes only such a need.
 */
function stillToBuy(group: GroupState, picks: readonly PickState[]): boolean {
  if (group.status === 'open') return true;
  if (group.status !== 'resolved') return false;
  return picks.some(
    (pick) => pick.id === group.resolvedGarmentId && pick.wanted,
  );
}

/** A pick that can still be chosen or set aside: on the wishlist, not dismissed. */
function isOpen(pick: PickState): boolean {
  return pick.wanted && pick.dismissedAt === null;
}

/** The other open picks, set aside because another was chosen or bought. */
function othersAside(picks: readonly PickState[], kept: number): Dismissal[] {
  return picks
    .filter((pick) => pick.id !== kept && isOpen(pick))
    .map((pick) => ({
      garmentId: pick.id,
      reason: 'chose_another',
      note: null,
    }));
}

/**
 * What `decision` changes, or why it is refused. `group` is undefined for
 * a suggestion outside any group (only its own dismissal applies);
 * `picks` are the group's garments (its picks and its resolving garment),
 * or the lone suggestion, or for `look-again` the piece itself. `clashes`
 * matter to an undo alone.
 */
export function decideSuggestion(
  group: GroupState | undefined,
  picks: readonly PickState[],
  decision: SuggestionDecision,
  clashes: UndoClashes = NO_CLASHES,
): DecisionOutcome {
  switch (decision.kind) {
    case 'undo-group':
      return undoGroup(group, picks, clashes);
    case 'dismiss-group':
      return dismissGroup(group, decision);
    case 'bought':
      return foundBy(
        group,
        decision.garmentId,
        boughtOf(group, picks, decision.garmentId),
      );
    case 'withdraw-group':
      return withdrawGroup(group, picks, decision.tokenId);
    case 'set-aside-group':
      return setAsideGroup(group);
    case 'undo-set-aside-group':
      return undoSetAsideGroup(group, picks, clashes);
    case 'undo-withdrawn-group':
      return undoWithdrawnGroup(group, picks, clashes);
    default: {
      const pick = picks.find((p) => p.id === decision.garmentId);
      return pick
        ? decideOnPick(group, picks, pick, decision, clashes)
        : NOT_IN_GROUP;
    }
  }
}

/** The need dropped without buying: only an open one, with the owner's reason and note. */
function dismissGroup(
  group: GroupState | undefined,
  decision: Extract<SuggestionDecision, { kind: 'dismiss-group' }>,
): DecisionOutcome {
  if (!group) return NOT_IN_GROUP;
  if (group.status !== 'open') return NOT_ALLOWED;
  return {
    ok: true,
    group: {
      status: 'dismissed',
      resolvedGarmentId: null,
      decided: true,
      dismissedReason: decision.reason,
      ownerNote: decision.note,
    },
    dismiss: [],
    restore: [],
  };
}

/**
 * The agent takes back a need the owner has not decided: the group and its
 * open picks withdrawn at one instant (decided_at and their dismissed_at,
 * the transaction's now()), which is how the owner's Undo finds them.
 * Picks the owner set aside keep their own reason.
 */
function withdrawGroup(
  group: GroupState | undefined,
  picks: readonly PickState[],
  tokenId: number,
): DecisionOutcome {
  if (!group) return NOT_IN_GROUP;
  if (group.status !== 'open') return NOT_ALLOWED;
  return {
    ok: true,
    group: {
      status: 'dismissed',
      resolvedGarmentId: null,
      decided: true,
      dismissedReason: 'withdrawn',
      withdrawnBy: tokenId,
    },
    dismiss: picks.filter(isOpen).map((pick) => ({
      garmentId: pick.id,
      reason: 'withdrawn',
      note: null,
      withdrawnBy: tokenId,
    })),
    restore: [],
  };
}

/**
 * An open need set aside with its session (#1359): the group dismissed
 * `session_set_aside` at the session's instant (the transaction's now()),
 * which is how the session's Undo finds it. Its picks are not written: a
 * dismissed need hides its open picks, and its Undo shows them again.
 */
function setAsideGroup(group: GroupState | undefined): DecisionOutcome {
  if (!group) return NOT_IN_GROUP;
  if (group.status !== 'open') return NOT_ALLOWED;
  return {
    ok: true,
    group: {
      status: 'dismissed',
      resolvedGarmentId: null,
      decided: true,
      dismissedReason: SESSION_SET_ASIDE,
    },
    dismiss: [],
    restore: [],
  };
}

/**
 * A need set aside with its session, back with the session's Undo. The Set
 * aside freed its name and its open picks' links, so either may stand
 * elsewhere now (UndoClash); its open picks were never written and simply
 * show again.
 */
function undoSetAsideGroup(
  group: GroupState | undefined,
  picks: readonly PickState[],
  clashes: UndoClashes,
): DecisionOutcome {
  if (!group) return NOT_IN_GROUP;
  if (group.dismissedReason !== SESSION_SET_ASIDE) return NOT_ALLOWED;
  if (clashes.nameTaken) return NAME_TAKEN;
  if (picks.some((pick) => isOpen(pick) && clashes.repeated.has(pick.id))) {
    return PRODUCT_REPEATED;
  }
  return { ok: true, group: REOPENED, dismiss: [], restore: [] };
}

/** `garmentId` bought for the group: a pick, or a garment of the owner's own. */
function boughtOf(
  group: GroupState | undefined,
  picks: readonly PickState[],
  garmentId: number,
): DecisionOutcome {
  if (!group) return NOT_IN_GROUP;
  // The garment need not be a pick: "Bought a different one" resolves
  // the group with a garment of the owner's own, but only a need still
  // to buy for, so a second different one (two phones, a double post)
  // never takes the place of the first.
  if (!picks.some((pick) => pick.id === garmentId)) {
    return stillToBuy(group, picks)
      ? resolvedBy(picks, garmentId)
      : NOT_ALLOWED;
  }
  // A pick bought after the need was settled by another purchase (a
  // different one, or a sibling bought): the purchase is recorded and
  // the pick is no longer set aside, but the first purchase stays the
  // need's answer: resolved_garment_id is never overwritten.
  if (
    group.status === 'resolved' &&
    group.resolvedGarmentId !== garmentId &&
    !stillToBuy(group, picks)
  ) {
    return {
      ok: true,
      group: undefined,
      dismiss: [],
      restore: isSetAside(picks, garmentId) ? [garmentId] : [],
    };
  }
  return resolvedBy(picks, garmentId);
}

/**
 * A purchase for a need that is for a piece the owner is looking for
 * (#1535): that piece is found, and the garment bought takes its places.
 * Whichever garment of the need it is, and also when an earlier purchase
 * settled the need already: the piece is still looked for (it was ticked
 * again, or brought back by a return). Buying the piece itself changes
 * nothing here: it keeps its id and its outfits.
 */
function foundBy(
  group: GroupState | undefined,
  garmentId: number,
  outcome: DecisionOutcome,
): DecisionOutcome {
  const piece = group?.piece;
  if (!outcome.ok || piece?.state !== 'wanted' || piece.id === garmentId) {
    return outcome;
  }
  return {
    ...outcome,
    dismiss: [
      ...outcome.dismiss,
      { garmentId: piece.id, reason: FOUND, note: null },
    ],
    swap: { from: piece.id, to: garmentId },
  };
}

/** `garmentId` is one of `picks` and dismissed: buying or choosing it restores it. */
function isSetAside(picks: readonly PickState[], garmentId: number): boolean {
  return picks.some(
    (pick) => pick.id === garmentId && pick.dismissedAt !== null,
  );
}

/**
 * The group resolved by `garmentId`, every other open pick set aside. The
 * garment itself is no longer set aside if it was: chosen or bought, it is
 * the answer (a pick bought from its page after another was chosen).
 */
function resolvedBy(
  picks: readonly PickState[],
  garmentId: number,
): DecisionOutcome {
  return {
    ok: true,
    group: {
      status: 'resolved',
      resolvedGarmentId: garmentId,
      decided: true,
      dismissedReason: null,
    },
    dismiss: othersAside(picks, garmentId),
    restore: isSetAside(picks, garmentId) ? [garmentId] : [],
  };
}

/**
 * The picks the group's decision set aside with `reason`, in its own
 * transaction, so at the very time it stamped on the group, and still on
 * the wishlist: a choice's chose_another siblings (what its undo, or the
 * chosen pick's own dismissal, restores) or a withdrawal's picks (what
 * the need's undo restores); not picks set aside before.
 */
function setAsideWith(
  group: GroupState,
  picks: readonly PickState[],
  reason: 'chose_another' | 'withdrawn',
): number[] {
  const decidedAt = group.decidedAt?.getTime();
  return picks
    .filter(
      (p) =>
        p.wanted &&
        p.dismissedReason === reason &&
        p.dismissedAt?.getTime() === decidedAt,
    )
    .map((p) => p.id);
}

/** The decisions about one of the group's garments. */
function decideOnPick(
  group: GroupState | undefined,
  picks: readonly PickState[],
  pick: PickState,
  decision: Extract<
    SuggestionDecision,
    {
      kind:
        | 'choose'
        | 'dismiss-pick'
        | 'undo-pick'
        | 'returned'
        | 'kept'
        | 'look-again'
        | 'withdraw-pick';
    }
  >,
  clashes: UndoClashes,
): DecisionOutcome {
  switch (decision.kind) {
    case 'choose':
      if (!group) return NOT_IN_GROUP;
      return group.status === 'open' && isOpen(pick)
        ? resolvedBy(picks, pick.id)
        : NOT_ALLOWED;
    case 'dismiss-pick':
      return dismissPick(group, picks, pick, decision);
    case 'undo-pick':
      return undoPick(group, picks, pick, clashes);
    case 'returned':
      return returnedOf(group, picks, pick, clashes);
    case 'kept':
      return keptOf(group, picks, pick);
    case 'look-again':
      return pick.wanted && pick.dismissedReason === FOUND
        ? { ok: true, group: undefined, dismiss: [], restore: [pick.id] }
        : NOT_ALLOWED;
    case 'withdraw-pick':
      return withdrawPick(group, pick, decision.tokenId);
  }
}

/**
 * The agent takes back one pick the owner has not decided: open, of an
 * open need (never the chosen one, whose need is resolved), or a lone one.
 */
function withdrawPick(
  group: GroupState | undefined,
  pick: PickState,
  tokenId: number,
): DecisionOutcome {
  if (!isOpen(pick) || (group !== undefined && group.status !== 'open')) {
    return NOT_ALLOWED;
  }
  return {
    ok: true,
    group: undefined,
    dismiss: [
      {
        garmentId: pick.id,
        reason: 'withdrawn',
        note: null,
        withdrawnBy: tokenId,
      },
    ],
    restore: [],
  };
}

/** The group `pick` settled: a chosen pick set aside, or a bought one returned, reopens it. */
function settledBy(
  group: GroupState | undefined,
  pick: PickState,
): GroupState | undefined {
  return group?.resolvedGarmentId === pick.id ? group : undefined;
}

/** An open pick set aside by the owner, with their reason and note. */
function dismissPick(
  group: GroupState | undefined,
  picks: readonly PickState[],
  pick: PickState,
  decision: Extract<SuggestionDecision, { kind: 'dismiss-pick' }>,
): DecisionOutcome {
  if (!isOpen(pick)) return NOT_ALLOWED;
  const settled = settledBy(group, pick);
  return {
    ok: true,
    group: settled ? REOPENED : undefined,
    dismiss: [
      { garmentId: pick.id, reason: decision.reason, note: decision.note },
    ],
    // The chosen one set aside: the options its choice set aside are
    // open again, as its undo would leave them.
    restore: settled ? setAsideWith(settled, picks, 'chose_another') : [],
  };
}

/**
 * A bought garment returned: set aside `returned`, its need reopened if it
 * settled one. The purchase freed the need's name (the name guard lets it
 * come round again), so when another need holds it now the return is
 * recorded and the need stays settled: reopening it would leave two open
 * needs of one name (#1367). Never refused for that: the garment went back.
 * The piece it was bought for is looked for again (#1535), unless another
 * garment bought for the need still stands for it.
 */
function returnedOf(
  group: GroupState | undefined,
  picks: readonly PickState[],
  pick: PickState,
  clashes: UndoClashes,
): DecisionOutcome {
  if (pick.wanted || pick.dismissedReason === 'returned') {
    return NOT_ALLOWED;
  }
  const reopens = settledBy(group, pick) !== undefined && !clashes.nameTaken;
  const others = picks.filter((other) => other.id !== pick.id);
  return {
    ok: true,
    group: reopens ? REOPENED : undefined,
    dismiss: [{ garmentId: pick.id, reason: 'returned', note: null }],
    restore: reopens || !others.some(isBought) ? foundPieceOf(group) : [],
  };
}

/**
 * A returned garment restored: Returned undone. Its need, open since, is
 * settled by it as a purchase settles one (its own dismissal cleared by
 * resolvedBy). A need settled, dismissed or withdrawn meanwhile keeps its
 * answer, and one it never reopened (returnedOf's name clash) or lost its
 * link to ("a different one", reopened) is left as it is.
 */
function keptOf(
  group: GroupState | undefined,
  picks: readonly PickState[],
  pick: PickState,
): DecisionOutcome {
  if (pick.wanted || pick.dismissedReason !== 'returned') return NOT_ALLOWED;
  return group?.status === 'open'
    ? foundBy(group, pick.id, resolvedBy(picks, pick.id))
    : { ok: true, group: undefined, dismiss: [], restore: [pick.id] };
}

/** Bought and kept: what can still stand for the piece its need was for. */
function isBought(pick: PickState): boolean {
  return !pick.wanted && pick.dismissedReason !== 'returned';
}

/** The piece the need is for, when something bought for it dismissed it `found`. */
function foundPieceOf(group: GroupState | undefined): number[] {
  return group?.piece?.state === 'found' ? [group.piece.id] : [];
}

/**
 * Whether a set-aside pick's own Undo may bring it back as far as its need
 * goes: it has none, or the need is open. One dismissed comes back with
 * the need (undoGroup), so the pages offer no Undo on its pick.
 */
export function pickUndoIsOwners(
  need: { status: OptionGroupStatus } | undefined,
): boolean {
  return need === undefined || need.status === 'open';
}

/** A pick set aside (not returned) and still wanted, whose group is open. */
function canRestore(group: GroupState | undefined, pick: PickState): boolean {
  return (
    pick.wanted &&
    pick.dismissedAt !== null &&
    pick.dismissedReason !== 'returned' &&
    pickUndoIsOwners(group)
  );
}

/**
 * A set-aside pick back into its open need (or none). The agent may have
 * suggested a withdrawn pick's link again since, and a pick set aside by
 * either frees a place the agent may have filled.
 */
function undoPick(
  group: GroupState | undefined,
  picks: readonly PickState[],
  pick: PickState,
  clashes: UndoClashes,
): DecisionOutcome {
  if (!canRestore(group, pick)) return NOT_ALLOWED;
  if (pick.dismissedReason === 'withdrawn' && clashes.repeated.has(pick.id)) {
    return PRODUCT_REPEATED;
  }
  if (group && picks.filter(isOpen).length >= MAX_OPTIONS_PER_GROUP) {
    return clash('need-full');
  }
  return { ok: true, group: undefined, dismiss: [], restore: [pick.id] };
}

/**
 * Whether the owner may undo a dismissed need on its own (undoGroup, and
 * the pages' Undo): any the owner dismissed, and one the app did (set
 * aside with its session, or withdrawn: NO_SIGNAL_REASONS) only while its
 * session is open, so no open need sits in a session that is past; the
 * session's Undo brings back what it took. Once the session is open again,
 * a need its Undo kept (UndoClash) is the owner's: never stuck.
 */
export function needUndoIsOwners(need: {
  dismissedReason: DismissReason | null;
  sessionOpen: boolean;
}): boolean {
  return !isNoSignal(need.dismissedReason) || need.sessionOpen;
}

/** A reason of NO_SIGNAL_REASONS: the app's, never the owner's word. */
export function isNoSignal(reason: string | null): reason is NoSignalReason {
  return (NO_SIGNAL_REASONS as readonly (string | null)[]).includes(reason);
}

/**
 * A withdrawn need back, with the picks withdrawn with it: the owner's
 * Undo of withdraw_suggestion (undoGroup), or its session's Undo of
 * withdraw_session. The withdrawal freed its name and its picks' links, so
 * either may stand elsewhere now (UndoClash).
 */
function undoWithdrawnGroup(
  group: GroupState | undefined,
  picks: readonly PickState[],
  clashes: UndoClashes,
): DecisionOutcome {
  if (!group) return NOT_IN_GROUP;
  if (group.dismissedReason !== 'withdrawn') return NOT_ALLOWED;
  if (clashes.nameTaken) return NAME_TAKEN;
  const restore = setAsideWith(group, picks, 'withdrawn');
  if (restore.some((id) => clashes.repeated.has(id))) {
    return PRODUCT_REPEATED;
  }
  return { ok: true, group: REOPENED, dismiss: [], restore };
}

/**
 * A need's decision undone. Another need may stand in its place whoever
 * decided it (UndoClashes.stands): one the owner set aside holds neither
 * its piece nor, once they look for such a piece, its name (#1535). The
 * owner's Undo gives way to that alone; a withdrawal also freed the name
 * and links the guards refuse. Its room cannot clash: nothing joins a
 * dismissed need, and its picks were open together. A need set aside or
 * withdrawn with a session now past is its session's to bring back
 * (needUndoIsOwners); otherwise undoSetAsideGroup's or
 * undoWithdrawnGroup's own checks.
 */
function undoGroup(
  group: GroupState | undefined,
  picks: readonly PickState[],
  clashes: UndoClashes,
): DecisionOutcome {
  if (!group) return NOT_IN_GROUP;
  if (group.status === 'dismissed') {
    if (!needUndoIsOwners(group)) return NOT_ALLOWED;
    if (clashes.stands) return NAME_TAKEN;
    switch (group.dismissedReason) {
      case SESSION_SET_ASIDE:
        return undoSetAsideGroup(group, picks, clashes);
      case 'withdrawn':
        return undoWithdrawnGroup(group, picks, clashes);
      default:
        return { ok: true, group: REOPENED, dismiss: [], restore: [] };
    }
  }
  if (group.status !== 'resolved') return NOT_ALLOWED;
  const resolver = picks.find((p) => p.id === group.resolvedGarmentId);
  // Resolved by a purchase: Returned is its undo. A resolving garment
  // deleted since (the foreign key nulled it) leaves nothing to keep.
  if (group.resolvedGarmentId !== null && !resolver?.wanted) {
    return NOT_ALLOWED;
  }
  // A choice held its name and piece; a deleted resolver let go of both.
  if (clashes.stands) return NAME_TAKEN;
  return {
    ok: true,
    group: REOPENED,
    dismiss: [],
    // What was bought for its piece deleted since: that is wanted again too.
    restore: [
      ...setAsideWith(group, picks, 'chose_another'),
      ...(picks.some(isBought) ? [] : foundPieceOf(group)),
    ],
  };
}

/**
 * A piece to buy of an agent outfit, as Love and choose its pieces judges it
 * (#1395): its need, where the need stands, and whether the piece is still
 * wanted (on the wishlist, not set aside).
 */
export interface OutfitPieceToChoose {
  garmentId: number;
  name: string | null;
  category: string;
  /** Null for a wishlist item in no need (the owner's own): nothing to choose. */
  needId: number | null;
  /** Null exactly when needId is. */
  needName: string | null;
  needStatus: OptionGroupStatus | null;
  resolvedGarmentId: number | null;
  wanted: boolean;
}

/**
 * The needs an outfit's pieces to buy hold more than one option of, as each
 * repeats: alternatives, so the outfit is not one look as proposed
 * (#1411). Give it only pieces still wanted (not gone). Used by
 * choosePieces and the agent card's primaryOf (src/web/outfits/
 * agent-cards.tsx), so the card offers Love and choose only where the
 * writer takes it.
 */
export function needsHeldTwice(
  pieces: readonly { needId: number | null }[],
): number[] {
  const seen = new Set<number>();
  const twice: number[] = [];
  for (const { needId } of pieces) {
    if (needId === null) continue;
    if (seen.has(needId) && !twice.includes(needId)) twice.push(needId);
    seen.add(needId);
  }
  return twice;
}

/** What Love and choose may do with an outfit's pieces to buy. */
export type PiecesChoice =
  /** The pieces whose need is open, each chosen; one chosen already needs nothing. */
  | { ok: true; choose: OutfitPieceToChoose[] }
  /**
   * A piece is gone: set aside (by the owner, or chose_another), withdrawn,
   * or under a need set aside (`offeredToStyle`'s rule, the card's
   * holdsPieceGone). The outfit needs a replacement.
   */
  | { ok: false; reason: 'needs-replacement'; pieces: OutfitPieceToChoose[] }
  /** Two options of one need: alternatives, never one look (needsHeldTwice). */
  | {
      ok: false;
      reason: 'alternatives';
      needs: { needId: number; name: string }[];
    };

export type PiecesRefusal = Extract<PiecesChoice, { ok: false }>;

/**
 * Love and choose its pieces (#1395, docs/plans/2026-12-15-session-review.md
 * section 5; #1411): an outfit with a piece gone needs a replacement, and
 * one holding two options of a need is alternatives: both refused whole.
 * Otherwise each piece whose need is still open is chosen; one chosen
 * already needs nothing. Pure: the writer (loveAndChoose, src/web/outfits/
 * love-and-choose.ts) reads the pieces under the owner lock and decides
 * `choose` through decideMany.
 */
export function choosePieces(
  pieces: readonly OutfitPieceToChoose[],
): PiecesChoice {
  // A need resolved by another piece while this one is still wanted cannot
  // arise (a choice or a purchase sets the open siblings aside): counted
  // gone, as it is no longer an option.
  const gone = pieces.filter(
    (piece) =>
      !piece.wanted ||
      piece.needStatus === 'dismissed' ||
      (piece.needStatus === 'resolved' &&
        piece.resolvedGarmentId !== piece.garmentId),
  );
  if (gone.length > 0) {
    return { ok: false, reason: 'needs-replacement', pieces: gone };
  }
  const twice = needsHeldTwice(pieces);
  if (twice.length > 0) {
    return {
      ok: false,
      reason: 'alternatives',
      // A piece with a need has its name: they are read in one join.
      needs: twice.map((needId) => ({
        needId,
        name: pieces.find((piece) => piece.needId === needId)!.needName!,
      })),
    };
  }
  return {
    ok: true,
    choose: pieces.filter((piece) => piece.needStatus === 'open'),
  };
}
