import {
  and,
  type AnyColumn,
  eq,
  inArray,
  isNull,
  ne,
  sql,
  type SQL,
} from 'drizzle-orm';
import type { Queryable } from '../../db/client';
import { garment, optionGroup } from '../../db/schema';
import { selectScalars } from '../../db/select-scalars';
import {
  type DismissReason,
  type DecisionOutcome,
  decideSuggestion,
  type GroupState,
  type OptionGroupStatus,
  type PickState,
  MAX_OPTIONS_PER_GROUP,
  NO_CLASHES,
  productUrlKey,
  type SuggestionDecision,
  type UndoClash,
  type UndoClashes,
} from '../../wardrobe/suggestions';
import type { GarmentStatus } from '../../wardrobe/status';
import type { SessionState } from '../../wardrobe/styling-sessions';
import { ownerTransaction } from '../auth/queries';
import { onWishlist, setGarmentStatus, wanted } from '../wardrobe/status';
import {
  judgePickSession,
  NAMED_SESSION_STATE,
  pickSessionScalars,
  type PickSessionRefusal,
  type SessionRefusal,
  sessionReady,
  sessionRefused,
  SESSION_TARGET_ID,
  sessionTargetSql,
} from './sessions';

/**
 * The writers of suggestions and option groups (the agent, #333). decide is the
 * one writer of a decision: every This one, Not for me, Bought it's
 * settling of the group, Returned and Undo, and the agent's withdrawals
 * (#1358). markSuggestion is the one writer of provenance,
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
  // dismiss-group and undo-group always name their group.
  throw new Error(`${decision.kind} names no group`);
}

export type DecideOutcome =
  | {
      ok: true;
      groupId: number | null;
      dismissed: number[];
      restored: number[];
    }
  | Refusal;

/** Not the owner's group, or not a suggestion of theirs: a 404 like an unknown id. */
const NOT_FOUND = { ok: false, reason: 'not-found' } as const;
/** Not where the decision applies (a stale page, a double tap): a 409. */
const NOT_ALLOWED = { ok: false, reason: 'not-allowed' } as const;
type Refusal =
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
}

interface PickRow {
  id: number;
  wanted: boolean;
  dismissedAt: string | null;
  dismissedReason: DismissReason | null;
  sourceUrl: string | null;
}

/** The subject's group id, as SQL: named, or the group the garment is a pick of or resolved. */
function groupIdSql(ownerId: number, subject: DecisionSubject): SQL {
  if ('groupId' in subject) return sql`${subject.groupId}::integer`;
  return sql`coalesce(
    (select ${garment.suggestionGroupId} from ${garment}
      where ${and(eq(garment.id, subject.garmentId), eq(garment.ownerId, ownerId))}),
    (select ${optionGroup.id} from ${optionGroup}
      where ${and(eq(optionGroup.resolvedGarmentId, subject.garmentId), eq(optionGroup.ownerId, ownerId))})
  )`;
}

/**
 * The group (null when there is none of the owner's) and the garments the
 * machine judges: its picks, the garment that resolved it, and the
 * subject garment when it is a suggestion of the owner's outside any group.
 * For an undo, also what it could repeat (UndoClashes): whether another
 * need holds the group's name (the name guard, the group left out) and
 * the products a link is matched against. One statement.
 */
async function readSubject(
  tx: Queryable,
  ownerId: number,
  subject: DecisionSubject,
  decision: SuggestionDecision,
): Promise<{
  group: GroupRow | null;
  picks: PickRow[];
  garmentStatus: GarmentStatus | null;
  nameTaken: boolean | undefined;
  products: SuggestedProduct[] | undefined;
}> {
  const garmentId = 'garmentId' in decision ? decision.garmentId : undefined;
  const id = groupIdSql(ownerId, subject);
  const resolvedOf = sql`(select ${optionGroup.resolvedGarmentId} from ${optionGroup} where ${optionGroup.id} = ${id})`;
  const undo = decision.kind === 'undo-group' || decision.kind === 'undo-pick';
  return selectScalars(tx, {
    nameTaken:
      decision.kind === 'undo-group'
        ? sql<boolean>`exists (${sameNameNeedSql(
            ownerId,
            sql`(select trim(${optionGroup.name}) from ${optionGroup} where ${optionGroup.id} = ${decision.groupId})`,
            decision.groupId,
          )})`
        : undefined,
    products: undo ? suggestedProductsSql(ownerId) : undefined,
    // The decision's garment, the owner's: a purchase must name one bought.
    garmentStatus: sql<GarmentStatus | null>`(
      select ${garment.status} from ${garment}
      where ${eq(garment.ownerId, ownerId)} and ${garment.id} = ${garmentId ?? null}::integer
    )`,
    group: sql<GroupRow | null>`(
      select json_build_object(
        'id', ${optionGroup.id},
        'status', ${optionGroup.status},
        'resolvedGarmentId', ${optionGroup.resolvedGarmentId},
        'dismissedReason', ${optionGroup.dismissedReason},
        'decidedAt', ${optionGroup.decidedAt}
      )
      from ${optionGroup}
      where ${optionGroup.id} = ${id} and ${eq(optionGroup.ownerId, ownerId)}
    )`,
    picks: sql<PickRow[]>`(
      select coalesce(json_agg(json_build_object(
        'id', ${garment.id},
        'wanted', ${garment.status} = 'wishlist',
        'dismissedAt', ${garment.dismissedAt},
        'dismissedReason', ${garment.dismissedReason},
        'sourceUrl', ${garment.sourceUrl}
      ) order by ${garment.id}), '[]')
      from ${garment}
      where ${eq(garment.ownerId, ownerId)} and (
        ${garment.suggestionGroupId} = ${id}
        or ${garment.id} = ${resolvedOf}
        ${
          'garmentId' in subject
            ? sql`or (${garment.id} = ${subject.garmentId} and ${garment.suggestedAt} is not null)`
            : sql``
        }
      )
    )`,
  });
}

function groupState(row: GroupRow): GroupState {
  return {
    status: row.status,
    resolvedGarmentId: row.resolvedGarmentId,
    dismissedReason: row.dismissedReason,
    decidedAt: row.decidedAt === null ? null : new Date(row.decidedAt),
  };
}

/** What an undo would repeat (UndoClashes); none unless readSubject read it. */
function clashesOf(read: Awaited<ReturnType<typeof readSubject>>): UndoClashes {
  const { products } = read;
  if (products === undefined) return NO_CLASHES;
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
    nameTaken: read.nameTaken ?? false,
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

/**
 * A decision's dismissals as updates: they share one reason, note and
 * withdrawing token (one pick's, the siblings' chose_another, a need's
 * withdrawn picks), so one update per triple.
 */
function dismissalWrites(
  tx: Queryable,
  ownerId: number,
  dismiss: Extract<DecisionOutcome, { ok: true }>['dismiss'],
): SQL[] {
  const byReason = new Map<string, number[]>();
  for (const { garmentId, reason, note, withdrawnBy } of dismiss) {
    const key = JSON.stringify([reason, note, withdrawnBy ?? null]);
    byReason.set(key, [...(byReason.get(key) ?? []), garmentId]);
  }
  return [...byReason].map(([key, ids]) => {
    const [reason, note, withdrawnBy] = JSON.parse(key) as [
      DismissReason | null,
      string | null,
      number | null,
    ];
    return tx
      .update(garment)
      .set({
        dismissedAt: sql`now()`,
        dismissedReason: reason,
        dismissedNote: note,
        withdrawnByTokenId: withdrawnBy,
      })
      .where(and(inArray(garment.id, ids), eq(garment.ownerId, ownerId)))
      .getSQL();
  });
}

/**
 * The machine's answer as update statements (the group's, then each
 * dismissal and restore), for decide to send as one statement.
 */
function outcomeWrites(
  tx: Queryable,
  ownerId: number,
  groupId: number | undefined,
  outcome: Extract<DecisionOutcome, { ok: true }>,
): SQL[] {
  const writes: SQL[] = [];
  if (outcome.group && groupId !== undefined) {
    const change = outcome.group;
    writes.push(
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
        .where(eq(optionGroup.id, groupId))
        .getSQL(),
    );
  }
  writes.push(...dismissalWrites(tx, ownerId, outcome.dismiss));
  if (outcome.restore.length > 0) {
    writes.push(
      tx
        .update(garment)
        .set({
          dismissedAt: null,
          dismissedReason: null,
          dismissedNote: null,
          withdrawnByTokenId: null,
        })
        .where(
          and(
            inArray(garment.id, outcome.restore),
            eq(garment.ownerId, ownerId),
          ),
        )
        .getSQL(),
    );
  }
  return writes;
}

/**
 * What the writer refuses before asking the machine: a group named that is
 * not the owner's, and a purchase not of a garment of theirs in the closet
 * (the pick just bought, or the different one).
 */
function refusalOf(
  subject: DecisionSubject,
  decision: SuggestionDecision,
  read: Awaited<ReturnType<typeof readSubject>>,
): Refusal | undefined {
  if ('groupId' in subject && !read.group) return NOT_FOUND;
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

/**
 * Decides `decision` for the owner, in their owner transaction (joined
 * when the caller holds it: "Bought it", buyWishlistItem).
 * The group is the one the decision names, else its garment's.
 * Dismissals and the group's decided_at are stamped with the
 * transaction's time (now()), so a choice and the siblings it set aside
 * share one instant, which is how its undo finds them. Returned archives
 * the bought garment (setGarmentStatus) in the same transaction.
 */
export function decide(
  db: Queryable,
  ownerId: number,
  decision: SuggestionDecision,
): Promise<DecideOutcome> {
  const subject = subjectOf(decision);
  return ownerTransaction(db, ownerId, 'decide', async (tx) => {
    const read = await readSubject(tx, ownerId, subject, decision);
    const refusal = refusalOf(subject, decision, read);
    if (refusal) return refusal;
    const outcome = decideSuggestion(
      read.group ? groupState(read.group) : undefined,
      read.picks.map(pickState),
      decision,
      clashesOf(read),
    );
    if (!outcome.ok) return machineRefusal(outcome.refusal);
    if (decision.kind === 'returned') {
      const archived = await setGarmentStatus(tx, decision.garmentId, ownerId, {
        event: 'archive',
      });
      if (!archived.ok) return NOT_ALLOWED;
    }

    const writes = outcomeWrites(tx, ownerId, read.group?.id, outcome);
    // One statement: each write a data-modifying CTE (they touch disjoint
    // rows), embedded through getSQL(), which Drizzle does not parenthesise.
    if (writes.length > 0) {
      await tx.execute(
        sql`with ${sql.join(
          writes.map(
            (write, index) => sql`${sql.raw(`w${index}`)} as (${write})`,
          ),
          sql`, `,
        )} select 1`,
      );
    }
    return {
      ok: true,
      groupId: read.group?.id ?? null,
      dismissed: outcome.dismiss.map((d) => d.garmentId),
      restored: outcome.restore,
    };
  });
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
 * (in any state but withdrawn), or any wishlist garment the owner set
 * aside, whoever added it. A withdrawal is the agent's own and carries no
 * "never again" (#1358).
 */
export interface SuggestedProduct {
  id: number;
  sourceUrl: string;
  /** Set aside: never proposed again, with its reason (null for a migrated rejection). */
  dismissed: boolean;
  dismissedReason: DismissReason | null;
}

/** The owner's products a new suggestion's link is matched against (SuggestedProduct). */
function suggestedProductsSql(ownerId: number): SQL<SuggestedProduct[]> {
  return sql<SuggestedProduct[]>`(
    select coalesce(json_agg(json_build_object(
      'id', ${garment.id},
      'sourceUrl', ${garment.sourceUrl},
      'dismissed', ${garment.dismissedAt} is not null,
      'dismissedReason', ${garment.dismissedReason}
    ) order by ${garment.id}), '[]')
    from ${garment}
    where ${and(
      eq(garment.ownerId, ownerId),
      sql`${garment.sourceUrl} is not null`,
      sql`(${garment.suggestedAt} is not null or ${garment.dismissedAt} is not null)`,
      notWithdrawn(garment.dismissedReason),
    )}
  )`;
}

/** Not withdrawn by the agent: the readers of the owner's word skip a withdrawal (#1358). */
export function notWithdrawn(reason: AnyColumn): SQL {
  return sql`${reason} is distinct from 'withdrawn'`;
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
  /** The product the link would repeat, if any. */
  same: SuggestedProduct | undefined;
  /** The session the agent named refused (judgePickSession), if any. */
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
 * product `url` would repeat, and the session the agent named, if any.
 * One statement, no lock: the writer judges again under the owner lock as
 * it marks.
 */
export async function suggestionRoom(
  db: Queryable,
  ownerId: number,
  groupId: number,
  url: string,
  sessionId: number | null = null,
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
    same: sameProduct(read.products, url),
    session: judgePickSession(sessionId, read),
  };
}

/**
 * The agent's product marked as its suggestion (suggest_garment, #337):
 * under the owner lock, the session the agent named (if any) and the
 * never-again rule judged on the rows as they are now (another call's mark
 * of the same link committed before this one took the lock), in one
 * statement, then markSuggestion, which joins the lock. The new garment is
 * neither suggested nor set aside yet, so it never matches itself.
 */
export function markSuggestedProduct(
  db: Queryable,
  ownerId: number,
  garmentId: number,
  provenance: Provenance,
  url: string,
  sessionId: number | null = null,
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
      ...pickSessionScalars(ownerId, provenance.groupId ?? -1, sessionId),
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

/**
 * The one writer of a suggestion's provenance after drizzle/0040: marks
 * the owner's garment `garmentId` as suggested now, only while it is on
 * the wishlist and not a suggestion already (the agent's tools, #337), and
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
  /** Per piece, '300.00'; null for none. */
  budget: string | null;
  note: string | null;
  /** The agent's token (null as Provenance's: a need with no agent to name). */
  tokenId: number | null;
  /**
   * The styling session it belongs to (#1359), which must be the owner's and
   * open; absent or null, the A1 bridge's (sessionTargetSql). Required from
   * the plan's PR A2.
   */
  sessionId?: number | null;
}

export type CreateGroupOutcome =
  | { ok: true; id: number }
  | NameRefusal
  | SessionRefusal;

/** The name guard's refusals (sameNameNeedSql): a new need's and a renamed one's. */
type NameRefusal =
  /** A need of that name is open already: add options to it instead. */
  | { ok: false; reason: 'open'; id: number }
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
}

/**
 * The agent's "never again" for needs (doc section 5), a guard on the name,
 * not an identity: the owner's need named `name` (trimmed, any case) that
 * is open, chosen and not bought yet, or set aside, open ones first, then
 * the newest; a reworded need passes, and the owner's reasons are the
 * agent's to heed. A need settled by a purchase is history and may come
 * round again, and so may one the agent withdrew (#1358). `exceptId`
 * leaves out the need being renamed (updateOptionGroup) or brought back
 * (the owner's Undo of a withdrawal, readSubject; `name` its stored name
 * as SQL, trimmed). A CTE body of id, status, dismissed_reason.
 */
function sameNameNeedSql(
  ownerId: number,
  name: string | SQL,
  exceptId?: number,
): SQL {
  return sql`
    select ${optionGroup.id} as id, ${optionGroup.status} as status,
      ${optionGroup.dismissedReason} as dismissed_reason
    from ${optionGroup}
    where ${and(
      eq(optionGroup.ownerId, ownerId),
      exceptId === undefined ? undefined : ne(optionGroup.id, exceptId),
      sql`lower(trim(${optionGroup.name})) = lower(${name})`,
      notWithdrawn(optionGroup.dismissedReason),
      sql`(${optionGroup.status} <> 'resolved' or exists (
        select 1 from ${garment}
        where ${garment.id} = ${optionGroup.resolvedGarmentId}
          and ${onWishlist()}
      ))`,
    )}
    order by ${optionGroup.status} = 'open' desc, ${optionGroup.id} desc
    limit 1`;
}

/** The guard's refusal of the need it found. */
function sameNameRefusal(row: SameNameRow): NameRefusal {
  if (row.status === 'open') return { ok: false, reason: 'open', id: row.id };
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
 * (sameNameNeedSql) and, when the agent named a session, by that session
 * (not the owner's, or not open: judged first). Under the owner lock, so
 * two calls with one name make one need; the lookup and the insert are
 * one statement. Its session is the named one, else the A1 bridge's
 * (sessionTargetSql).
 */
export function createOptionGroup(
  db: Queryable,
  ownerId: number,
  need: NeedInput,
): Promise<CreateGroupOutcome> {
  const sessionId = need.sessionId ?? null;
  return ownerTransaction(db, ownerId, 'createOptionGroup', async (tx) => {
    const { rows } = await tx.execute<{
      createdId: number | null;
      sameId: number | null;
      status: OptionGroupStatus | null;
      dismissedReason: DismissReason | null;
      sessionState: SessionState | null;
    }>(sql`
      with same as (${sameNameNeedSql(ownerId, need.name)}),
      ${sessionTargetSql(ownerId, need.tokenId, sessionId, sql`not exists (select from same)`)},
      created as (
        insert into ${optionGroup} (owner_id, name, budget, note, suggested_by_token_id, session_id)
        select ${ownerId}::int, ${need.name}::text, ${need.budget}::numeric,
          ${need.note}::text, ${need.tokenId}::int, ${SESSION_TARGET_ID}
        where not exists (select from same) and ${sessionReady(sessionId)}
        returning id
      )
      select (select id from created) as "createdId", same.id as "sameId",
        same.status, same.dismissed_reason as "dismissedReason",
        ${NAMED_SESSION_STATE} as "sessionState"
      from (values (1)) as one left join same on true`);
    const [row] = rows;
    const refused = sessionRefused(sessionId, row.sessionState);
    if (refused) return refused;
    if (row.createdId !== null) return { ok: true, id: row.createdId };
    return sameNameRefusal({
      id: row.sameId!,
      status: row.status!,
      dismissedReason: row.dismissedReason,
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
  | NameRefusal;

/**
 * The one writer of an open need's name, budget and note after its insert
 * (the agent's update_need, #1358; decide owns its state): only the owner's
 * need, only while open, a new name refused by the same guard as a new
 * need's (sameNameNeedSql, the need itself left out, so a change of case
 * passes). Under the owner lock; the guard and the update are one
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
      ? sql`select null::int as id, null::text as status, null::text as dismissed_reason where false`
      : sameNameNeedSql(ownerId, changes.name, groupId);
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
        ),
      )
      .returning({
        id: optionGroup.id,
        name: optionGroup.name,
        budget: optionGroup.budget,
        note: optionGroup.note,
      });
    // The status is the statement's snapshot, before the update: what
    // refused it when nothing was updated.
    const { rows } = await tx.execute<{
      status: OptionGroupStatus | null;
      same: SameNameRow | null;
      updated: UpdatedNeed | null;
    }>(sql`
      with same as (${same}), updated as (${update.getSQL()})
      select
        (select ${optionGroup.status} from ${optionGroup} where ${ownNeed}) as status,
        (select json_build_object('id', id, 'status', status, 'dismissedReason', dismissed_reason) from same) as same,
        (select json_build_object('id', id, 'name', name, 'budget', budget::text, 'note', note) from updated) as updated`);
    const [row] = rows;
    if (row.updated) return { ok: true, need: row.updated };
    if (row.status === null) return { ok: false, reason: 'not-found' };
    if (row.status !== 'open' || !row.same) {
      return { ok: false, reason: 'decided' };
    }
    return sameNameRefusal(row.same);
  });
}
