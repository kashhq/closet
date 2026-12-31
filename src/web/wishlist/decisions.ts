import { and, eq, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Queryable } from '../../db/client';
import {
  capsule,
  capsuleGarment,
  garment,
  optionGroup,
  outfitSlot,
  stylingSession,
} from '../../db/schema';
import { selectScalars } from '../../db/select-scalars';
import { writeAll } from '../../db/write-all';
import {
  type DismissReason,
  type DecisionOutcome,
  decideSuggestion,
  type GroupState,
  type OptionGroupStatus,
  type PickState,
  type PieceState,
  MAX_OPTIONS_PER_GROUP,
  NO_CLASHES,
  productUrlKey,
  SESSION_SET_ASIDE,
  type SuggestionDecision,
  type UndoClash,
  type UndoClashes,
} from '../../wardrobe/suggestions';
import type { GarmentStatus } from '../../wardrobe/status';
import { nextWaitingNeed, type QueuedNeed } from '../../wardrobe/review-queue';
import { ownerTransaction } from '../auth/queries';
import { type CapsuleRef, capsuleRefSql } from '../capsules/ref';
import {
  cascadeRowsSql,
  judgeCascade,
  type JudgedReaction,
  reactionWrites,
} from '../outfits/reactions';
import { type MovedPlaces, movePlaces } from '../wardrobe/garment-places';
import { needBudgetSql } from '../wardrobe/private-fields';
import {
  isFound,
  isLookedFor,
  isReturned,
  onWishlist,
  setGarmentStatus,
  wanted,
} from '../wardrobe/status';
import {
  judgePickSession,
  NAMED_SESSION_COLUMNS,
  namedSessionSql,
  type NamedSessionRow,
  pickSessionScalars,
  type PickSessionRefusal,
  type SessionRefusal,
  sessionRefused,
  SESSION_WRITABLE,
} from './sessions';
import { ownersWord } from './owners-word';
import { needSettledBySql } from './queries';

/**
 * The writers of suggestions and option groups (the agent, #333). decideMany
 * is the one writer of a decision, decide its one-item case: every This
 * one, Not for me, Bought it's settling of the group, Returned, its
 * Restore and Undo,
 * the agent's withdrawals (#1358) with the agent outfits they take
 * (judgeCascade, #1383), and a session's moves (transitionSession folds
 * its read and writes into its own statements, #1359). markSuggestion is the one writer of provenance,
 * createOptionGroup of a new need and updateOptionGroup of an open need's
 * words (the agent's tools, #337, #1358). All four hold the owner lock, and so does every other writer of option_group and
 * of a suggestion's columns (only drizzle/0040's migration wrote them
 * otherwise, alone at boot), so no row lock is needed. Nothing is deleted:
 * a turned-down pick or need is dismissed, for the agent to learn from
 * (deleteGarment refuses a suggestion).
 */

/** What a decision is about: a group it names, else its garment's. */
type DecisionSubject = { groupId: number } | { garmentId: number };

function subjectOf(decision: SuggestionDecision): DecisionSubject {
  if ('groupId' in decision && decision.groupId !== undefined) {
    return { groupId: decision.groupId };
  }
  if ('garmentId' in decision) return { garmentId: decision.garmentId };
  // A need's own decisions always name their group.
  throw new Error(`${decision.kind} names no group`);
}

/** One decision's rows, as decideMany answers them. */
export interface Decided {
  groupId: number | null;
  /** It settled that need, rather than leaving it as it was. */
  settled: boolean;
  dismissed: number[];
  restored: number[];
  /** The piece a purchase found, and where the garment bought took its place (#1535). */
  found?: FoundPiece;
  /** The capsule its session builds, when a purchase added the garment to it (#1386). */
  capsuleJoined?: CapsuleRef;
  /**
   * Where the owner goes next (`leadOn`, #1393): the need of its session
   * still waiting on them (nextWaitingNeed), null once none does.
   * Undefined when not asked, or for a lone suggestion (no session).
   */
  next?: { sessionId: number; needId: number | null };
}

/** A piece the owner was looking for, found by a purchase: its places are the garment's now. */
export interface FoundPiece extends MovedPlaces {
  pieceId: number;
}

/**
 * The agent outfits a withdrawal took with it, or an Undo of one brought
 * back (judgeCascade): the batch's, not one decision's.
 */
export interface CascadedOutfits {
  withdrawn: number[];
  restored: number[];
}

export type DecideOutcome =
  | ({ ok: true; outfits: CascadedOutfits } & Decided)
  | Refusal;

/** Every decision made, or the first refused (`index` its place), nothing written. */
export type DecideManyOutcome =
  | { ok: true; decided: Decided[]; outfits: CascadedOutfits }
  | (Refusal & { index: number });

/** Not the owner's group, or not a suggestion of theirs: a 404 like an unknown id. */
const NOT_FOUND = { ok: false, reason: 'not-found' } as const;
/** Not where the decision applies (a stale page, a double tap): a 409. */
const NOT_ALLOWED = { ok: false, reason: 'not-allowed' } as const;
export type Refusal =
  | typeof NOT_FOUND
  | typeof NOT_ALLOWED
  /** An Undo that would repeat what stands now (UndoClash): a 409 saying which. */
  | { ok: false; reason: UndoClash };

interface GroupRow {
  id: number;
  status: OptionGroupStatus;
  resolvedGarmentId: number | null;
  dismissedReason: DismissReason | null;
  decidedAt: string | null;
  sessionOpen: boolean;
  /** The piece the owner is looking for that it is for (#1535). */
  piece: PieceState | null;
  sessionId: number;
  /** The capsule its session builds, the owner's (#1386). */
  capsule: CapsuleRef | null;
  /** The decision's garment is a member of it already. */
  inCapsule: boolean;
  /** Its session's needs in the agent's order: read only `withQueue`. */
  queue?: QueuedNeed[];
}

interface PickRow {
  id: number;
  wanted: boolean;
  dismissedAt: string | null;
  dismissedReason: DismissReason | null;
  sourceUrl: string | null;
}

/** What one subject reads (subjectsReadSql): the machine's inputs. */
export interface SubjectRead {
  /** Null when there is none of the owner's. */
  group: GroupRow | null;
  /** Its picks, the garment that resolved it, and a lone suggestion or returned garment named. */
  picks: PickRow[];
  /**
   * The decision's garment when the owner looks for it, or did until it was
   * found (#1535): what `look-again` is about. Never among `picks`, where
   * the decisions on an option would take it for one.
   */
  piece: PickRow | null;
  /** The decision's garment, the owner's: a purchase must name one bought. */
  garmentStatus: GarmentStatus | null;
  /** Another need holds the group's name (the name guard) or its piece, read only `withClashes`. */
  nameTaken: boolean;
  /** That need still stands (UndoClashes.stands). */
  stands: boolean;
}

/** The decisions a link may clash for (the product rule, UndoClashes). */
const PRODUCT_KINDS: ReadonlySet<SuggestionDecision['kind']> = new Set([
  'undo-group',
  'undo-pick',
  'undo-set-aside-group',
  'undo-withdrawn-group',
]);
/** The decisions that ask what the rest of the wardrobe holds: those, and Returned (the name). */
const CLASH_KINDS: ReadonlySet<SuggestionDecision['kind']> = new Set([
  ...PRODUCT_KINDS,
  'returned',
]);

/**
 * The decisions that may withdraw a piece or bring one back, and so take
 * or restore the agent outfits holding it (judgeCascade, #1383).
 */
const CASCADE_KINDS: ReadonlySet<SuggestionDecision['kind']> = new Set([
  'withdraw-pick',
  'withdraw-group',
  'undo-pick',
  'undo-group',
]);

/** A garment as the machine reads it (PickRow). */
const PICK_JSON = sql<PickRow>`json_build_object(
  'id', ${garment.id},
  'wanted', ${garment.status} = 'wishlist',
  'dismissedAt', ${garment.dismissedAt},
  'dismissedReason', ${garment.dismissedReason},
  'sourceUrl', ${garment.sourceUrl}
)`;

/** The subject group's row, aliased: its name and id correlate the reads beside it. */
const subjectGroup = alias(optionGroup, 'subject_group');

/**
 * The machine's inputs for every subject of `subjects`, a relation of
 * (ordinal, group_id, garment_id, by_garment), as one JSON list in ordinal order, for a
 * statement of the caller's (one selectScalars column). Each subject's group
 * is the one it names, else the group its garment is a pick of or resolved,
 * else the standing need for it when it is a piece the owner is looking for
 * (#1535: "Bought it" on the piece itself settles that need)
 * (none when it is not the owner's); its garments are the group's picks,
 * the garment that resolved it, and the named garment when it is a
 * suggestion of the owner's outside any group, or one returned (a
 * different one lost its need when that reopened). `withClashes` reads whether
 * another need holds the group's name (sameNameNeedSql, the group left
 * out) or stands for its piece (standingNeedForSql), and whether that one
 * still stands; the products a link is matched against are
 * suggestedProductsSql, read once beside it. `withQueue` reads the group's session's needs, each
 * waiting on the owner or not (an open need with a wanted option), in the
 * agent's order: where a page's decision leads (decideMany's `leadOn`).
 * decideMany's (a VALUES list) and transitionSession's (a session's needs)
 * read.
 */
export function subjectsReadSql(
  ownerId: number,
  subjects: SQL,
  withClashes: boolean,
  withQueue = false,
): SQL<SubjectRead[]> {
  const garmentOf = sql`(select ${garment.suggestionGroupId} from ${garment}
    where ${garment.id} = subject.garment_id and ${eq(garment.ownerId, ownerId)})`;
  const resolvedBy = needSettledBySql(sql`subject.garment_id`, ownerId);
  // Its place in the owner's needs: the status of the one that has it.
  const placeTakenBy = withClashes
    ? sql`(select coalesce(
        (select status from (${standingNeedForSql(
          ownerId,
          sql`${subjectGroup.lookingForGarmentId}`,
          sql`${subjectGroup.id}`,
        )}) as same_piece),
        (select status from (${sameNameNeedSql(
          ownerId,
          sql`trim(${subjectGroup.name})`,
          {
            exceptId: sql`${subjectGroup.id}`,
            lookingFor: sql`${subjectGroup.lookingForGarmentId}`,
          },
        )}) as same_name)
      ))`
    : sql`null::text`;
  const queue = withQueue
    ? sql`, 'queue', (
        select json_agg(json_build_object(
          'id', ${optionGroup.id},
          'waiting', ${optionGroup.status} = 'open' and exists (
            select 1 from ${garment}
            where ${and(eq(garment.suggestionGroupId, optionGroup.id), wanted())}
          )
        ) order by ${optionGroup.id})
        from ${optionGroup}
        where ${eq(optionGroup.ownerId, ownerId)} and ${optionGroup.sessionId} = ${subjectGroup.sessionId}
      )`
    : sql``;
  return sql<SubjectRead[]>`(
    select coalesce(json_agg(json_build_object(
      'group', case when ${subjectGroup.id} is null then null else json_build_object(
        'id', ${subjectGroup.id},
        'status', ${subjectGroup.status},
        'resolvedGarmentId', ${subjectGroup.resolvedGarmentId},
        'dismissedReason', ${subjectGroup.dismissedReason},
        'decidedAt', ${subjectGroup.decidedAt},
        'sessionOpen', exists (
          select 1 from ${stylingSession}
          where ${stylingSession.id} = ${subjectGroup.sessionId} and ${stylingSession.state} = 'open'
        ),
        'piece', (
          select json_build_object('id', ${garment.id}, 'state', case
            when ${isLookedFor()} and ${wanted()} then 'wanted'
            when ${onWishlist()} and ${isFound()} then 'found'
            else 'other'
          end)
          from ${garment}
          where ${garment.id} = ${subjectGroup.lookingForGarmentId} and ${eq(garment.ownerId, ownerId)}
        ),
        'sessionId', ${subjectGroup.sessionId},
        'capsule', (
          select ${capsuleRefSql(stylingSession.capsuleId, stylingSession.ownerId)}
          from ${stylingSession} where ${stylingSession.id} = ${subjectGroup.sessionId}
        ),
        'inCapsule', exists (
          select 1 from ${stylingSession}
          join ${capsuleGarment} on ${capsuleGarment.capsuleId} = ${stylingSession.capsuleId}
          where ${stylingSession.id} = ${subjectGroup.sessionId}
            and ${capsuleGarment.garmentId} = subject.garment_id
        )${queue}
      ) end,
      'picks', (
        select coalesce(json_agg(${PICK_JSON} order by ${garment.id}), '[]')
        from ${garment}
        where ${eq(garment.ownerId, ownerId)} and (
          ${garment.suggestionGroupId} = ${subjectGroup.id}
          or ${garment.id} = ${subjectGroup.resolvedGarmentId}
          or (subject.by_garment and ${garment.id} = subject.garment_id and (${garment.suggestedAt} is not null or ${isReturned()}))
        )
      ),
      'piece', (
        select ${PICK_JSON} from ${garment}
        where ${eq(garment.ownerId, ownerId)} and ${garment.id} = subject.garment_id
          and (${isLookedFor()} or ${isFound()})
      ),
      'garmentStatus', (
        select ${garment.status} from ${garment}
        where ${eq(garment.ownerId, ownerId)} and ${garment.id} = subject.garment_id
      ),
      'nameTaken', place.taken_by is not null,
      'stands', coalesce(place.taken_by <> 'dismissed', false)
    ) order by subject.ordinal), '[]')
    from ${subjects} as subject(ordinal, group_id, garment_id, by_garment)
    left join ${optionGroup} as subject_group on ${eq(subjectGroup.ownerId, ownerId)}
      and ${subjectGroup.id} = case when subject.by_garment
        then coalesce(${garmentOf}, ${resolvedBy}, (select id from (${standingNeedForSql(
          ownerId,
          sql`subject.garment_id`,
        )}) as standing))
        else subject.group_id end
    left join lateral (select ${placeTakenBy} as taken_by) as place
      on ${subjectGroup.id} is not null
  )`;
}

/**
 * The decisions' subjects as subjectsReadSql's relation: the group a
 * decision names, its garment (a purchase's, read for its status, also
 * "Bought a different one"'s beside its group), and whether the garment is
 * the subject (its group the one it is a pick of or resolved).
 */
function subjectValues(decisions: readonly SuggestionDecision[]): SQL {
  return sql`(values ${sql.join(
    decisions.map((decision, index) => {
      const subject = subjectOf(decision);
      const groupId = 'groupId' in subject ? subject.groupId : null;
      const garmentId = 'garmentId' in decision ? decision.garmentId : null;
      return sql`(${index}::int, ${groupId}::int, ${garmentId}::int, ${groupId === null}::boolean)`;
    }),
    sql`, `,
  )})`;
}

function groupState(row: GroupRow): GroupState {
  return {
    status: row.status,
    resolvedGarmentId: row.resolvedGarmentId,
    dismissedReason: row.dismissedReason,
    decidedAt: row.decidedAt === null ? null : new Date(row.decidedAt),
    sessionOpen: row.sessionOpen,
    piece: row.piece,
  };
}

/** What an undo would repeat (UndoClashes); none without `products` (not read). */
function clashesOf(
  read: SubjectRead,
  products: readonly SuggestedProduct[] | undefined,
): UndoClashes {
  if (products === undefined) {
    return { ...NO_CLASHES, nameTaken: read.nameTaken, stands: read.stands };
  }
  // A pick never matches itself: set aside by the owner, it is one of the products.
  const repeated = read.picks.filter(
    (pick) =>
      pick.sourceUrl !== null &&
      sameProduct(
        products.filter((p) => p.id !== pick.id),
        pick.sourceUrl,
      ) !== undefined,
  );
  return {
    nameTaken: read.nameTaken,
    stands: read.stands,
    repeated: new Set(repeated.map((pick) => pick.id)),
  };
}

function pickState(row: PickRow): PickState {
  return {
    id: row.id,
    wanted: row.wanted,
    dismissedAt: row.dismissedAt === null ? null : new Date(row.dismissedAt),
    dismissedReason: row.dismissedReason,
  };
}

/** A decision the machine took, with its group (null for a lone suggestion). */
export interface Judged {
  decision: SuggestionDecision;
  groupId: number | null;
  outcome: Extract<DecisionOutcome, { ok: true }>;
  /** A purchase's: the garment bought, and the capsule its need's session builds. */
  joins?: { garmentId: number; capsule: CapsuleRef };
}

/**
 * What the writer refuses before asking the machine: a group named that is
 * not the owner's, and a purchase not of a garment of theirs in the closet
 * (the pick just bought, or the different one).
 */
function refusalOf(
  decision: SuggestionDecision,
  read: SubjectRead,
): Refusal | undefined {
  if ('groupId' in subjectOf(decision) && !read.group) return NOT_FOUND;
  if (decision.kind !== 'bought' || read.garmentStatus === 'closet') {
    return undefined;
  }
  return read.garmentStatus === null ? NOT_FOUND : NOT_ALLOWED;
}

/** The machine's refusal as decide answers it. */
function machineRefusal(
  refusal: Extract<DecisionOutcome, { ok: false }>['refusal'],
): Refusal {
  switch (refusal) {
    case 'not-in-group':
      return NOT_FOUND;
    case 'not-allowed':
      return NOT_ALLOWED;
    default:
      return { ok: false, reason: refusal };
  }
}

/** What the machine judges `decision` on: the need's garments, or the piece looked for again. */
function picksOf(
  { kind }: SuggestionDecision,
  { picks, piece }: SubjectRead,
): readonly PickRow[] {
  if (kind !== 'look-again') return picks;
  return piece ? [piece] : [];
}

/**
 * One decision judged on its subject's read (subjectsReadSql) and the
 * products (read only for an undo): the writer's own refusals, then the
 * pure machine's (decideSuggestion).
 */
export function judgeDecision(
  decision: SuggestionDecision,
  read: SubjectRead,
  products: readonly SuggestedProduct[] | undefined,
): Judged | Refusal {
  const refusal = refusalOf(decision, read);
  if (refusal) return refusal;
  const outcome = decideSuggestion(
    read.group ? groupState(read.group) : undefined,
    picksOf(decision, read).map(pickState),
    decision,
    clashesOf(read, products),
  );
  if (!outcome.ok) return machineRefusal(outcome.refusal);
  const capsule = read.group?.capsule;
  return {
    decision,
    groupId: read.group?.id ?? null,
    outcome,
    ...(decision.kind === 'bought' &&
      capsule && { joins: { garmentId: decision.garmentId, capsule } }),
  };
}

/**
 * Rows touched twice in one statement of data-modifying CTEs are
 * undefined in Postgres, so many decisions must be about distinct needs
 * and garments: a caller's bug, never the owner's.
 */
function assertDisjoint(judged: readonly Judged[]): void {
  const groups = new Set<number>();
  const garments = new Set<number>();
  for (const { decision, groupId, outcome } of judged) {
    if (groupId !== null && outcome.group) {
      if (groups.has(groupId)) throw new Error(`Need ${groupId} decided twice`);
      groups.add(groupId);
    }
    for (const id of [
      ...outcome.dismiss.map((d) => d.garmentId),
      ...outcome.restore,
    ]) {
      if (garments.has(id)) {
        throw new Error(`Garment ${id} written twice (${decision.kind})`);
      }
      garments.add(id);
    }
  }
}

/** Ids by an identical value's key: one update per distinct value, whatever the count. */
function byKey<T>(
  items: readonly T[],
  key: (item: T) => unknown,
  id: (item: T) => number,
) {
  const groups = new Map<string, { item: T; ids: number[] }>();
  for (const item of items) {
    const k = JSON.stringify(key(item));
    const group = groups.get(k);
    if (group) group.ids.push(id(item));
    else groups.set(k, { item, ids: [id(item)] });
  }
  return [...groups.values()];
}

/**
 * The judged decisions as update statements, for one statement of
 * data-modifying CTEs (writeAll): the groups' changes, one update per
 * distinct change; the dismissals, one per reason, note and withdrawing
 * token (a choice's chose_another siblings, a need's withdrawn picks);
 * every restore in one; the capsule memberships the decisions end
 * (leftCapsulesWrite) and those a purchase starts (joinedCapsulesWrite).
 * So the count of updates never grows with the count of needs, only with
 * how many kinds of change they take.
 */
export function decisionWrites(
  tx: Queryable,
  ownerId: number,
  judged: readonly Judged[],
): SQL[] {
  assertDisjoint(judged);
  const changes = judged.flatMap(({ groupId, outcome }) =>
    outcome.group && groupId !== null
      ? [{ groupId, change: outcome.group }]
      : [],
  );
  const writes = byKey(
    changes,
    ({ change }) => change,
    ({ groupId }) => groupId,
  ).map(({ item: { change }, ids }) =>
    tx
      .update(optionGroup)
      .set({
        status: change.status,
        resolvedGarmentId: change.resolvedGarmentId,
        decidedAt: change.decided ? sql`now()` : null,
        dismissedReason: change.dismissedReason,
        withdrawnByTokenId: change.withdrawnBy ?? null,
        ...(change.ownerNote !== undefined && {
          ownerNote: change.ownerNote,
        }),
      })
      .where(
        and(inArray(optionGroup.id, ids), eq(optionGroup.ownerId, ownerId)),
      )
      .getSQL(),
  );
  const dismissals = judged.flatMap(({ outcome }) => outcome.dismiss);
  for (const { item, ids } of byKey(
    dismissals,
    ({ reason, note, withdrawnBy }) => [reason, note, withdrawnBy ?? null],
    ({ garmentId }) => garmentId,
  )) {
    writes.push(
      tx
        .update(garment)
        .set({
          dismissedAt: sql`now()`,
          dismissedReason: item.reason,
          dismissedNote: item.note,
          withdrawnByTokenId: item.withdrawnBy ?? null,
        })
        .where(and(inArray(garment.id, ids), eq(garment.ownerId, ownerId)))
        .getSQL(),
    );
  }
  const restore = judged.flatMap(({ outcome }) => outcome.restore);
  if (restore.length > 0) {
    writes.push(
      tx
        .update(garment)
        .set({
          dismissedAt: null,
          dismissedReason: null,
          dismissedNote: null,
          withdrawnByTokenId: null,
        })
        .where(and(inArray(garment.id, restore), eq(garment.ownerId, ownerId)))
        .getSQL(),
    );
  }
  const leaving = leftCapsulesWrite(tx, ownerId, judged);
  if (leaving) writes.push(leaving);
  const joining = joinedCapsulesWrite(tx, ownerId, judged);
  if (joining) writes.push(joining);
  return writes;
}

/**
 * A piece the owner turned down leaves every capsule (#1454: a capsule
 * never shows a piece set aside): each garment a decision dismisses
 * (Not for me, a choice's chose_another siblings, a withdrawal), and the
 * still-wanted picks of each need it dismisses, which take no dismissal
 * of their own (Not this need right now, a session's Set aside: the need
 * hides them). Only wishlist items: an owned garment never leaves. In the
 * decision's own statement, under its owner lock, so the decision and the
 * leaving are one. An Undo does not bring the membership back (owner
 * decision on #1457): the owner adds the piece again.
 */
function leftCapsulesWrite(
  tx: Queryable,
  ownerId: number,
  judged: readonly Judged[],
): SQL | undefined {
  const garmentIds = judged.flatMap(({ outcome }) =>
    outcome.dismiss.map((d) => d.garmentId),
  );
  const groupIds = judged.flatMap(({ groupId, outcome }) =>
    outcome.group?.status === 'dismissed' && groupId !== null ? [groupId] : [],
  );
  if (garmentIds.length === 0 && groupIds.length === 0) return undefined;
  const turnedDown = or(
    garmentIds.length > 0 ? inArray(garment.id, garmentIds) : undefined,
    groupIds.length > 0
      ? inArray(garment.suggestionGroupId, groupIds)
      : undefined,
  );
  return tx
    .delete(capsuleGarment)
    .where(
      and(
        inArray(
          capsuleGarment.capsuleId,
          tx
            .select({ id: capsule.id })
            .from(capsule)
            .where(eq(capsule.ownerId, ownerId)),
        ),
        inArray(
          capsuleGarment.garmentId,
          tx
            .select({ id: garment.id })
            .from(garment)
            .where(and(eq(garment.ownerId, ownerId), onWishlist(), turnedDown)),
        ),
      ),
    )
    .getSQL();
}

/**
 * A garment bought for a need of a session building a capsule joins it
 * (#1386), in the purchase's statement, under its owner lock. Both sides
 * are joined on the owner: a capsule only ever holds its owner's garments,
 * which the capsule filter relies on. A member already (a piece to buy,
 * or a found piece's place, movePlaces) stays as it is.
 */
function joinedCapsulesWrite(
  tx: Queryable,
  ownerId: number,
  judged: readonly Judged[],
): SQL | undefined {
  const pairs = judged.flatMap(({ joins }) =>
    joins
      ? [and(eq(capsule.id, joins.capsule.id), eq(garment.id, joins.garmentId))]
      : [],
  );
  if (pairs.length === 0) return undefined;
  return tx
    .insert(capsuleGarment)
    .select(
      tx
        .select({ capsuleId: capsule.id, garmentId: garment.id })
        .from(capsule)
        .innerJoin(garment, eq(garment.ownerId, capsule.ownerId))
        .where(and(eq(capsule.ownerId, ownerId), or(...pairs))),
    )
    .onConflictDoNothing()
    .getSQL();
}

/** The capsule `one`'s purchase added its garment to: not one already there, or moved there. */
function capsuleJoinedBy(
  one: Judged,
  { group }: SubjectRead,
  found: FoundPiece | undefined,
): CapsuleRef | undefined {
  const capsule = one.joins?.capsule;
  if (!capsule || group?.inCapsule || found?.capsules.includes(capsule.id)) {
    return undefined;
  }
  return capsule;
}

/**
 * The agent outfits that hold a piece the decisions name, as
 * cascadeRowsSql's `ids`: the picks of each need named, and each garment
 * named. A superset: judgeCascade takes only those a withdrawal or its
 * Undo moves.
 */
function outfitsHoldingSql(
  ownerId: number,
  decisions: readonly SuggestionDecision[],
): SQL {
  const groupIds = decisions.flatMap((d) =>
    'groupId' in d && d.groupId !== undefined ? [d.groupId] : [],
  );
  const garmentIds = decisions.flatMap((d) =>
    'garmentId' in d ? [d.garmentId] : [],
  );
  return sql`select ${outfitSlot.outfitId} from ${outfitSlot}
    where ${outfitSlot.garmentId} in (
      select ${garment.id} from ${garment}
      where ${eq(garment.ownerId, ownerId)} and (
        ${garment.suggestionGroupId} = any(${sql.param(groupIds)}::int[])
        or ${garment.id} = any(${sql.param(garmentIds)}::int[])
      )
    )`;
}

/**
 * The outfits the judged decisions take or bring back (judgeCascade): the
 * picks they withdraw, and those they restore that were withdrawn (a
 * choice's siblings restored never were).
 */
function cascadeOf(
  judged: readonly Judged[],
  reads: readonly SubjectRead[],
  rows: Parameters<typeof judgeCascade>[0],
): JudgedReaction[] {
  const wasWithdrawn = new Set(
    reads.flatMap((read) =>
      read.picks.flatMap((pick) =>
        pick.dismissedReason === 'withdrawn' ? [pick.id] : [],
      ),
    ),
  );
  return judgeCascade(rows, {
    withdrawn: new Set(
      judged.flatMap(({ outcome }) =>
        outcome.dismiss.flatMap((d) =>
          d.reason === 'withdrawn' ? [d.garmentId] : [],
        ),
      ),
    ),
    restored: new Set(
      judged.flatMap(({ outcome }) =>
        outcome.restore.filter((id) => wasWithdrawn.has(id)),
      ),
    ),
  });
}

/**
 * Decides every one of `decisions` for the owner, in their owner
 * transaction (joined when the caller holds it: "Bought it",
 * buyWishlistItem), or none: the first refused is the answer and nothing
 * is written. Each decision's group is the one it names, else its
 * garment's; they must be about distinct needs and garments. One read
 * (subjectsReadSql, and for a withdrawal or an Undo the agent outfits
 * holding its pieces, locked) and one write (decisionWrites, and the
 * outfits judgeCascade moves) for any count, plus Returned's archive of
 * each garment it takes back (setGarmentStatus) and, for a purchase that
 * found a piece the owner was looking for, its places moved to the garment
 * (movePlaces, #1535). Dismissals and the
 * groups' decided_at are stamped with the transaction's time (now()), so a
 * choice and the siblings it set aside share one instant, which is how its
 * undo finds them. `leadOn` (a page's decision, #1393) reads each group's
 * session's needs in the same read and answers where each decision leads
 * (`Decided.next`), so leading on costs no statement.
 */
export function decideMany(
  db: Queryable,
  ownerId: number,
  decisions: readonly SuggestionDecision[],
  { leadOn = false }: { leadOn?: boolean } = {},
): Promise<DecideManyOutcome> {
  const clashes = decisions.some((d) => CLASH_KINDS.has(d.kind));
  const products = decisions.some((d) => PRODUCT_KINDS.has(d.kind));
  const cascades = decisions.some((d) => CASCADE_KINDS.has(d.kind));
  return ownerTransaction(db, ownerId, 'decide', async (tx) => {
    const read = await selectScalars(tx, {
      subjects: subjectsReadSql(
        ownerId,
        subjectValues(decisions),
        clashes,
        leadOn,
      ),
      products: products ? suggestedProductsSql(ownerId) : undefined,
      outfits: cascades
        ? cascadeRowsSql(ownerId, outfitsHoldingSql(ownerId, decisions))
        : undefined,
    });
    const judged: Judged[] = [];
    for (const [index, decision] of decisions.entries()) {
      const one = judgeDecision(decision, read.subjects[index], read.products);
      if ('ok' in one) return { ...one, index };
      judged.push(one);
    }
    for (const [index, { decision }] of judged.entries()) {
      if (decision.kind !== 'returned') continue;
      const archived = await setGarmentStatus(tx, decision.garmentId, ownerId, {
        event: 'archive',
      });
      if (!archived.ok) return { ...NOT_ALLOWED, index };
    }
    // Before the writes: they take the piece, dismissed, out of its capsules.
    const found = await swapFound(tx, judged);
    const reacted = read.outfits
      ? cascadeOf(judged, read.subjects, read.outfits)
      : [];
    await writeAll(tx, [
      ...decisionWrites(tx, ownerId, judged),
      ...reactionWrites(tx, ownerId, reacted),
    ]);
    return {
      ok: true,
      decided: judged.map((one, index) => ({
        groupId: one.groupId,
        settled: one.outcome.group?.status === 'resolved',
        dismissed: one.outcome.dismiss.map((d) => d.garmentId),
        restored: one.outcome.restore,
        found: found.get(one),
        capsuleJoined: capsuleJoinedBy(
          one,
          read.subjects[index],
          found.get(one),
        ),
        next: leadOn ? nextOf(read.subjects[index], one) : undefined,
      })),
      outfits: cascadedOutfits(reacted),
    };
  });
}

/** The pieces the judged purchases found, each one's places given to the garment bought. */
async function swapFound(
  tx: Queryable,
  judged: readonly Judged[],
): Promise<Map<Judged, FoundPiece>> {
  const found = new Map<Judged, FoundPiece>();
  for (const one of judged) {
    const { swap } = one.outcome;
    if (!swap) continue;
    const moved = await movePlaces(
      tx,
      { fromId: swap.from, toId: swap.to },
      'drop',
    );
    found.set(one, { pieceId: swap.from, ...moved });
  }
  return found;
}

/**
 * Where a decision leads: its group's session's next need waiting on the
 * owner, the group itself judged as the decision leaves it (the queue was
 * read before the write): still open with a wanted option not just set
 * aside, or one just restored. Undefined for a lone suggestion.
 */
function nextOf(read: SubjectRead, { outcome }: Judged): Decided['next'] {
  const { group } = read;
  if (!group?.queue) return undefined;
  const dismissed = new Set(outcome.dismiss.map((d) => d.garmentId));
  const restored = new Set(outcome.restore);
  const status = outcome.group?.status ?? group.status;
  const waiting =
    status === 'open' &&
    read.picks.some(
      (pick) =>
        pick.wanted &&
        (pick.dismissedAt === null
          ? !dismissed.has(pick.id)
          : restored.has(pick.id)),
    );
  return {
    sessionId: group.sessionId,
    needId: nextWaitingNeed(group.queue, { id: group.id, waiting }),
  };
}

/** The outfits a cascade moved, by which way. */
export function cascadedOutfits(
  reacted: readonly JudgedReaction[],
): CascadedOutfits {
  return {
    withdrawn: reacted.flatMap((r) =>
      r.to === 'declined' ? [r.outfitId] : [],
    ),
    restored: reacted.flatMap((r) => (r.to === 'declined' ? [] : [r.outfitId])),
  };
}

/**
 * Decides `decision` for the owner: decideMany's one-item case, so there
 * is one writer of these columns. Returned archives the bought garment in
 * the same transaction.
 */
export async function decide(
  db: Queryable,
  ownerId: number,
  decision: SuggestionDecision,
  options: { leadOn?: boolean } = {},
): Promise<DecideOutcome> {
  const outcome = await decideMany(db, ownerId, [decision], options);
  if (!outcome.ok) return { ok: false, reason: outcome.reason };
  return { ok: true, ...outcome.decided[0], outfits: outcome.outfits };
}

/** The group's open options (on the wishlist, not set aside): what MAX_OPTIONS_PER_GROUP bounds. */
function openOptionsSql(groupId: number): SQL<number> {
  return sql<number>`(select count(*)::int from ${garment} where ${and(
    eq(garment.suggestionGroupId, groupId),
    wanted(),
  )})`;
}

/**
 * A product with a link the agent may not suggest again: one it suggested
 * (in any state but withdrawn, and but an open pick of a need set aside
 * with its session), or any wishlist garment the owner set aside, whoever
 * added it. A withdrawal is the agent's own and a session's Set aside "not
 * this batch": neither carries "never again" (NO_SIGNAL_REASONS).
 */
export interface SuggestedProduct {
  id: number;
  sourceUrl: string;
  /** The need it was suggested for; null for the owner's own item or a lone (legacy) suggestion. */
  groupId: number | null;
  /** Set aside: never proposed again, with its reason (null for a migrated rejection). */
  dismissed: boolean;
  dismissedReason: DismissReason | null;
}

/** The owner's products a new suggestion's link is matched against (SuggestedProduct). */
export function suggestedProductsSql(ownerId: number): SQL<SuggestedProduct[]> {
  return sql<SuggestedProduct[]>`(
    select coalesce(json_agg(json_build_object(
      'id', ${garment.id},
      'sourceUrl', ${garment.sourceUrl},
      'groupId', ${garment.suggestionGroupId},
      'dismissed', ${garment.dismissedAt} is not null,
      'dismissedReason', ${garment.dismissedReason}
    ) order by ${garment.id}), '[]')
    from ${garment}
    where ${and(
      eq(garment.ownerId, ownerId),
      sql`${garment.sourceUrl} is not null`,
      sql`(${garment.suggestedAt} is not null or ${garment.dismissedAt} is not null)`,
      ownersWord(garment.dismissedReason),
      // An open pick hidden with its need's session: its own state is no word.
      sql`(${garment.dismissedAt} is not null or not exists (
        select 1 from ${optionGroup}
        where ${optionGroup.id} = ${garment.suggestionGroupId}
          and ${optionGroup.dismissedReason} = ${SESSION_SET_ASIDE}
      ))`,
    )}
  )`;
}

/** The product `url` would repeat (productUrlKey): one set aside first, else one suggested. */
function sameProduct(
  products: readonly SuggestedProduct[],
  url: string,
): SuggestedProduct | undefined {
  const key = productUrlKey(url);
  // A link that is not a URL (a stored one the garment form took) matches nothing.
  if (key === undefined) return undefined;
  const same = products.filter((p) => productUrlKey(p.sourceUrl) === key);
  return same.find((p) => p.dismissed) ?? same[0];
}

/** Where a new pick of group `groupId` would go, judged before its product is fetched. */
export interface SuggestionRoom {
  /** missing: not the owner's; closed: resolved or set aside; full: MAX_OPTIONS_PER_GROUP open options. */
  group: 'missing' | 'closed' | 'full' | 'room';
  /** The open options the group holds. */
  openOptions: number;
  /** The product the link would repeat, if any. */
  same: SuggestedProduct | undefined;
  /** The session the agent named refused (judgePickSession), if it is. */
  session: PickSessionRefusal | null;
}

function groupRoom(
  status: OptionGroupStatus | null,
  openOptions: number,
): SuggestionRoom['group'] {
  if (status === null) return 'missing';
  if (status !== 'open') return 'closed';
  return openOptions >= MAX_OPTIONS_PER_GROUP ? 'full' : 'room';
}

/**
 * markSuggestedProduct's rules read ahead, for suggest_garment (#337) to
 * refuse before it spends a link import: the group's state and room, the
 * product `url` would repeat, and the session the agent named. One
 * statement, no lock: the writer judges again under the owner lock as it
 * marks.
 */
export async function suggestionRoom(
  db: Queryable,
  ownerId: number,
  groupId: number,
  url: string,
  sessionId: number,
): Promise<SuggestionRoom> {
  const read = await selectScalars(db, {
    status: sql<OptionGroupStatus | null>`(select ${optionGroup.status} from ${optionGroup} where ${and(
      eq(optionGroup.id, groupId),
      eq(optionGroup.ownerId, ownerId),
    )})`,
    openOptions: openOptionsSql(groupId),
    products: suggestedProductsSql(ownerId),
    ...pickSessionScalars(ownerId, groupId, sessionId),
  });
  return {
    group: groupRoom(read.status, read.openOptions),
    openOptions: read.openOptions,
    same: sameProduct(read.products, url),
    session: judgePickSession(sessionId, read),
  };
}

/**
 * The agent's product marked as its suggestion (suggest_garment, #337):
 * under the owner lock, the session the agent named and the never-again
 * rule judged on the rows as they are now (another call's mark of the same
 * link committed before this one took the lock), in one statement, then
 * markSuggestion, which joins the lock. The new garment is neither
 * suggested nor set aside yet, so it never matches itself. Always into a
 * need (PickProvenance): a lone suggestion is legacy only (the plan's
 * decision 12.1), and a pick's session is its need's.
 */
export function markSuggestedProduct(
  db: Queryable,
  ownerId: number,
  garmentId: number,
  provenance: PickProvenance,
  url: string,
  sessionId: number,
): Promise<
  | 'marked'
  | 'refused'
  | 'full'
  | { same: SuggestedProduct }
  | PickSessionRefusal
> {
  return ownerTransaction(db, ownerId, 'markSuggestedProduct', async (tx) => {
    const read = await selectScalars(tx, {
      products: suggestedProductsSql(ownerId),
      ...pickSessionScalars(ownerId, provenance.groupId, sessionId),
    });
    const refused = judgePickSession(sessionId, read);
    if (refused) return refused;
    const same = sameProduct(read.products, url);
    if (same) return { same };
    return markSuggestion(tx, ownerId, garmentId, provenance);
  });
}

/** What makes a wishlist garment a suggestion: who proposed it, where, why, and its rank. */
export interface Provenance {
  tokenId: number | null;
  groupId: number | null;
  note: string | null;
  rank: number | null;
}

/** The agent's new pick's provenance: always into a need (markSuggestedProduct). */
export type PickProvenance = Provenance & { groupId: number };

/**
 * The one writer of a suggestion's provenance after drizzle/0040: marks
 * the owner's garment `garmentId` as suggested now, only while it is on
 * the wishlist, not a suggestion already and not something the owner is
 * looking for (the agent's tools, #337), and
 * only into an open group of the same owner holding fewer than
 * MAX_OPTIONS_PER_GROUP open options (on the wishlist, not set aside).
 * Under the owner lock, so two at once cannot both take the last place.
 * Provenance is kept once the garment is bought, which is why no check
 * constraint can hold the wishlist rule: it is this writer's. One
 * statement inside the lock; `full` when only the group's room refused it.
 */
export function markSuggestion(
  db: Queryable,
  ownerId: number,
  garmentId: number,
  provenance: Provenance,
): Promise<'marked' | 'refused' | 'full'> {
  const { groupId } = provenance;
  const openOptions = openOptionsSql(groupId ?? -1);
  const groupOpen = sql`exists (select 1 from ${optionGroup} where ${and(
    eq(optionGroup.id, groupId ?? -1),
    eq(optionGroup.ownerId, ownerId),
    eq(optionGroup.status, 'open'),
  )})`;
  return ownerTransaction(db, ownerId, 'markSuggestion', async (tx) => {
    const markable = and(
      eq(garment.id, garmentId),
      eq(garment.ownerId, ownerId),
      onWishlist(),
      isNull(garment.suggestedAt),
      // What the owner is looking for is theirs, never an option (#1535).
      isNull(garment.lookingForAt),
      groupId === null ? undefined : groupOpen,
    );
    const marked = await tx
      .update(garment)
      .set({
        suggestedAt: sql`now()`,
        addedByTokenId: provenance.tokenId,
        suggestionGroupId: groupId,
        suggestionNote: provenance.note,
        suggestionRank: provenance.rank,
      })
      .where(
        and(
          markable,
          groupId === null
            ? undefined
            : sql`${openOptions} < ${MAX_OPTIONS_PER_GROUP}`,
        ),
      )
      .returning({ id: garment.id });
    if (marked.length === 1) return 'marked';
    // Only a refusal reads again, to say whether the group's room was why.
    if (groupId === null) return 'refused';
    const [markableRow] = await tx
      .select({ id: garment.id })
      .from(garment)
      .where(markable);
    return markableRow ? 'full' : 'refused';
  });
}

/** A new need as the agent states it (create_option_group, #337). */
export interface NeedInput {
  /** Trimmed, never blank. */
  name: string;
  /**
   * Per piece, '300.00'; null for none. Never stored for a need for a piece
   * (`lookingForId`): the piece's own is its only one (needBudgetSql).
   */
  budget: string | null;
  note: string | null;
  /** The agent's token (null as Provenance's: a need with no agent to name). */
  tokenId: number | null;
  /**
   * The styling session it belongs to (#1359): the owner's, open, and with
   * room under the cap if this is its first row (namedSessionSql).
   */
  sessionId: number;
  /**
   * The piece the owner is looking for that it is for (#1535): the owner's,
   * still looked for, and with no standing need yet.
   */
  lookingForId?: number;
}

export type CreateGroupOutcome =
  | { ok: true; id: number }
  | NameRefusal
  | PieceRefusal
  | SessionRefusal;

/** The piece named is not one the owner is looking for (any more). */
export type PieceRefusal =
  /** Not in their wardrobe: a 404 like an unknown id. */
  | { ok: false; reason: 'piece-not-found' }
  /** Bought, found, unticked or set aside: a 409. */
  | { ok: false; reason: 'piece-not-wanted' };

/** The name guard's refusals (sameNameNeedSql): a new need's and a renamed one's. */
export type NameRefusal =
  /**
   * A need of that name is open already: add options to it instead. Its
   * budget and note as they stand, so a reuse can show the words it kept
   * (suggest_garment's needName, #1490), and the piece it is for (#1535).
   */
  | {
      ok: false;
      reason: 'open';
      id: number;
      budget: string | null;
      note: string | null;
      lookingForId: number | null;
    }
  /** The owner chose an option for a need of that name and has not bought it yet: decided. */
  | { ok: false; reason: 'chosen'; id: number }
  /**
   * The owner set a need of that name aside: never proposed again (the
   * agent's feedback), whatever the reason; the owner's Undo reopens it.
   */
  | {
      ok: false;
      reason: 'dismissed';
      id: number;
      dismissedReason: DismissReason | null;
    };

/** A need of the same name (sameNameNeedSql), as the guard read it. */
interface SameNameRow {
  id: number;
  status: OptionGroupStatus;
  dismissedReason: DismissReason | null;
  budget: string | null;
  note: string | null;
  lookingForId: number | null;
}

/** A need as the guards read it (SameNameRow), over `optionGroup`: the owner's own agent reads it. */
const NEED_ROW = sql`${optionGroup.id} as id, ${optionGroup.status} as status,
  ${optionGroup.dismissedReason} as dismissed_reason,
  ${needBudgetSql('OWN')} as budget, ${optionGroup.note} as note,
  ${optionGroup.lookingForGarmentId} as looking_for_id,
  ${optionGroup.sessionId} as session_id`;

/** NEED_ROW's columns by name, to read a CTE of it. */
const NEED_ROW_NAMES = sql.raw(
  'id, status, dismissed_reason, budget, note, looking_for_id, session_id',
);

/** Over a resolved `optionGroup`: the pick chosen is not bought yet. */
const CHOICE_UNBOUGHT = sql`exists (
  select 1 from ${garment}
  where ${garment.id} = ${optionGroup.resolvedGarmentId} and ${onWishlist()}
)`;

/**
 * The need that stands for the piece `pieceId` the owner is looking for
 * (#1535): open, or chosen and not bought yet, open first. At most one: a
 * new need is refused while it stands, and so is an Undo that would bring
 * back another (option_group_looking_for_garment_id_open_unique holds the
 * open half). A CTE body of NEED_ROW.
 */
function standingNeedForSql(
  ownerId: number,
  pieceId: SQL,
  exceptId?: SQL,
): SQL {
  return sql`
    select ${NEED_ROW}
    from ${optionGroup}
    where ${and(
      eq(optionGroup.ownerId, ownerId),
      sql`${optionGroup.lookingForGarmentId} = ${pieceId}`,
      exceptId === undefined ? undefined : ne(optionGroup.id, exceptId),
      sql`(${optionGroup.status} = 'open'
        or (${optionGroup.status} = 'resolved' and ${CHOICE_UNBOUGHT}))`,
    )}
    order by ${optionGroup.status} = 'open' desc, ${optionGroup.id} desc
    limit 1`;
}

/**
 * The agent's "never again" for needs (doc section 5), a guard on the name,
 * not an identity: the owner's need named `name` (trimmed, any case) that
 * is open, chosen and not bought yet, or set aside, open ones first, then
 * the newest; a reworded need passes, and the owner's reasons are the
 * agent's to heed. A need settled by a purchase is history and may come
 * round again, and so may one the agent withdrew (#1358) or one set aside
 * with its session (#1359). `exceptId` leaves out the need being renamed
 * (updateOptionGroup) or brought back (an Undo, or Returned's reopen,
 * subjectsReadSql; `name` its stored name as SQL, trimmed). `lookingFor`,
 * the piece the need is for (#1535): the owner started looking for it after
 * they set such a need aside, so that refusal no longer speaks; one after
 * it does. A CTE body of NEED_ROW.
 */
function sameNameNeedSql(
  ownerId: number,
  name: string | SQL,
  { exceptId, lookingFor }: { exceptId?: number | SQL; lookingFor?: SQL } = {},
): SQL {
  const lookedForSince = lookingFor
    ? sql`(select ${garment.lookingForAt} from ${garment} where ${and(
        sql`${garment.id} = ${lookingFor}`,
        eq(garment.ownerId, ownerId),
      )})`
    : sql`null::timestamptz`;
  return sql`
    select ${NEED_ROW}
    from ${optionGroup}
    where ${and(
      eq(optionGroup.ownerId, ownerId),
      exceptId === undefined ? undefined : ne(optionGroup.id, exceptId),
      sql`lower(trim(${optionGroup.name})) = lower(${name})`,
      ownersWord(optionGroup.dismissedReason),
      sql`(${optionGroup.status} <> 'dismissed'
        or (${optionGroup.decidedAt} < ${lookedForSince}) is not true)`,
      sql`(${optionGroup.status} <> 'resolved' or ${CHOICE_UNBOUGHT})`,
    )}
    order by ${optionGroup.status} = 'dismissed', ${optionGroup.status} = 'open' desc, ${optionGroup.id} desc
    limit 1`;
}

/** The guard's refusal of the need it found. */
function sameNameRefusal(row: SameNameRow): NameRefusal {
  if (row.status === 'open') {
    return {
      ok: false,
      reason: 'open',
      id: row.id,
      budget: row.budget,
      note: row.note,
      lookingForId: row.lookingForId,
    };
  }
  if (row.status === 'resolved') {
    return { ok: false, reason: 'chosen', id: row.id };
  }
  return {
    ok: false,
    reason: 'dismissed',
    id: row.id,
    dismissedReason: row.dismissedReason,
  };
}

/**
 * The one writer of a new option group: the owner's open need, its
 * provenance the agent's token, refused by the name guard
 * (sameNameNeedSql) and by its session (not the owner's, not open, or
 * full at its first row: namedSessionSql, judged first; with `reuseOpen`
 * an open need of the session named is answered even when that session is
 * past, and nothing is written there). Under the owner
 * lock, so two calls with one name make one need; the lookup and the
 * insert are one statement. One for a piece the owner is looking for
 * (`lookingForId`, #1535) is refused too while another need stands for the
 * piece, whatever its name. With `reuseOpen` (needNamed, which answers an
 * open need instead of refusing it) an open need of that name and session
 * that is for no piece yet is made this piece's: its options were asked for
 * the piece, and buying one must find it. Its budget goes then: the need
 * takes the piece's, as one created for it does.
 */
export function createOptionGroup(
  db: Queryable,
  ownerId: number,
  need: NeedInput,
  { reuseOpen = false }: { reuseOpen?: boolean } = {},
): Promise<CreateGroupOutcome> {
  const pieceId = need.lookingForId ?? null;
  const piece = sql`${pieceId}::int`;
  // Private once the piece is known, and still so when the piece is deleted
  // and the link with it: so never on the need's row.
  const budget = pieceId === null ? need.budget : null;
  return ownerTransaction(db, ownerId, 'createOptionGroup', async (tx) => {
    const { rows } = await tx.execute<
      {
        createdId: number | null;
        sameId: number | null;
        status: OptionGroupStatus | null;
        dismissedReason: DismissReason | null;
        budget: string | null;
        note: string | null;
        lookingForId: number | null;
        sameSessionId: number | null;
        pieceWanted: boolean | null;
      } & NamedSessionRow
    >(sql`
      with piece as (
        select (${isLookedFor()} and ${wanted()}) as wanted
        from ${garment}
        where ${garment.id} = ${piece} and ${eq(garment.ownerId, ownerId)}
      ),
      standing as (${standingNeedForSql(ownerId, piece)}),
      named as (${sameNameNeedSql(ownerId, need.name, { lookingFor: piece })}),
      same as (
        select ${NEED_ROW_NAMES} from standing
        union all
        select ${NEED_ROW_NAMES} from named where not exists (select from standing)
      ),
      ${namedSessionSql(ownerId, need.sessionId)},
      created as (
        insert into ${optionGroup} (owner_id, name, budget, note, suggested_by_token_id, session_id, looking_for_garment_id)
        select ${ownerId}::int, ${need.name}::text, ${budget}::numeric,
          ${need.note}::text, ${need.tokenId}::int, ${need.sessionId}::int, ${piece}
        where not exists (select from same) and ${SESSION_WRITABLE}
          and (${piece} is null or exists (select from piece where wanted))
        returning id
      ),
      linked as (
        update ${optionGroup} set looking_for_garment_id = ${piece}, budget = null
        where ${reuseOpen} and ${optionGroup.id} = (select id from same where status = 'open')
          and ${optionGroup.lookingForGarmentId} is null
          and ${optionGroup.sessionId} = ${need.sessionId}::int
          and ${SESSION_WRITABLE} and exists (select from piece where wanted)
        returning looking_for_garment_id as piece_id, ${needBudgetSql('OWN')} as budget
      )
      select (select id from created) as "createdId", same.id as "sameId",
        same.status, same.dismissed_reason as "dismissedReason",
        case when exists (select from linked) then (select budget from linked) else same.budget end as budget,
        same.note, coalesce((select piece_id from linked), same.looking_for_id) as "lookingForId",
        same.session_id as "sameSessionId",
        (select wanted from piece) as "pieceWanted", ${NAMED_SESSION_COLUMNS}
      from (values (1)) as one left join same on true`);
    const [row] = rows;
    // The need to add to is in the session named: its picks are judged by
    // judgePickSession, which lets an open need take them.
    const reused =
      reuseOpen &&
      row.status === 'open' &&
      row.sameSessionId === need.sessionId;
    const refused = reused ? null : sessionRefused(row);
    if (refused) return refused;
    if (pieceId !== null && !row.pieceWanted) {
      return {
        ok: false,
        reason:
          row.pieceWanted === null ? 'piece-not-found' : 'piece-not-wanted',
      };
    }
    if (row.createdId !== null) return { ok: true, id: row.createdId };
    return sameNameRefusal({
      id: row.sameId!,
      status: row.status!,
      dismissedReason: row.dismissedReason,
      budget: row.budget,
      note: row.note,
      lookingForId: row.lookingForId,
    });
  });
}

/** An open need's words as the agent corrects them (update_need, #1358): what is given changes. */
export interface NeedChanges {
  /** Trimmed, never blank. */
  name?: string;
  /** Per piece, '300.00'; null clears it. */
  budget?: string | null;
  /** Null clears it. */
  note?: string | null;
}

/** The need as it stands after an update. */
export interface UpdatedNeed {
  id: number;
  name: string;
  budget: string | null;
  note: string | null;
}

export type UpdateGroupOutcome =
  | { ok: true; need: UpdatedNeed }
  /** Not the owner's need: a 404 like an unknown id. */
  | { ok: false; reason: 'not-found' }
  /** Chosen, bought, set aside or withdrawn: decided, never edited. */
  | { ok: false; reason: 'decided' }
  /** A budget for a need whose piece has its own (`lookingForId`): edited there. */
  | { ok: false; reason: 'piece-budget'; lookingForId: number }
  | NameRefusal;

/**
 * The one writer of an open need's name, budget and note after its insert
 * (the agent's update_need, #1358; decide owns its state): only the owner's
 * need, only while open, a new name refused by the same guard as a new
 * need's (sameNameNeedSql, the need itself left out, so a change of case
 * passes), a budget refused on a need for a piece, whose budget is the
 * piece's (needBudgetSql). Under the owner lock; the guard and the update are one
 * statement. `changes` names at least one field (the tool's schema).
 */
export function updateOptionGroup(
  db: Queryable,
  ownerId: number,
  groupId: number,
  changes: NeedChanges,
): Promise<UpdateGroupOutcome> {
  const same =
    changes.name === undefined
      ? sql`select null::int as id, null::text as status, null::text as dismissed_reason, null::text as budget, null::text as note, null::int as looking_for_id, null::int as session_id where false`
      : sameNameNeedSql(ownerId, changes.name, { exceptId: groupId });
  const ownNeed = and(
    eq(optionGroup.id, groupId),
    eq(optionGroup.ownerId, ownerId),
  );
  return ownerTransaction(db, ownerId, 'updateOptionGroup', async (tx) => {
    const update = tx
      .update(optionGroup)
      .set(changes)
      .where(
        and(
          ownNeed,
          eq(optionGroup.status, 'open'),
          sql`not exists (select from same)`,
          changes.budget ? isNull(optionGroup.lookingForGarmentId) : undefined,
        ),
      )
      .returning({
        id: optionGroup.id,
        name: optionGroup.name,
        // As every read of the need answers it: its piece's when it has none.
        budget: needBudgetSql('OWN').as('budget'),
        note: optionGroup.note,
      });
    // The status is the statement's snapshot, before the update: what
    // refused it when nothing was updated.
    const { rows } = await tx.execute<{
      status: OptionGroupStatus | null;
      pieceId: number | null;
      same: SameNameRow | null;
      updated: UpdatedNeed | null;
    }>(sql`
      with same as (${same}), updated as (${update.getSQL()})
      select
        (select ${optionGroup.status} from ${optionGroup} where ${ownNeed}) as status,
        (select ${optionGroup.lookingForGarmentId} from ${optionGroup} where ${ownNeed}) as "pieceId",
        (select json_build_object('id', id, 'status', status, 'dismissedReason', dismissed_reason, 'budget', budget, 'note', note, 'lookingForId', looking_for_id) from same) as same,
        (select json_build_object('id', id, 'name', name, 'budget', budget::text, 'note', note) from updated) as updated`);
    const [row] = rows;
    if (row.updated) return { ok: true, need: row.updated };
    if (row.status === null) return { ok: false, reason: 'not-found' };
    if (row.status !== 'open') return { ok: false, reason: 'decided' };
    if (row.same) return sameNameRefusal(row.same);
    if (row.pieceId !== null) {
      return {
        ok: false,
        reason: 'piece-budget',
        lookingForId: row.pieceId,
      };
    }
    // Decided by a transaction the statement's snapshot did not see.
    return { ok: false, reason: 'decided' };
  });
}
