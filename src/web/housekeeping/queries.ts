import { and, eq, type SQL, sql } from 'drizzle-orm';
import type { Queryable } from '../../db/client';
import { selectScalars } from '../../db/select-scalars';
import {
  file,
  garment,
  housekeepingProposal,
  housekeepingProposalItem,
  housekeepingProposalLine,
} from '../../db/schema';
import type { IsoDate } from '../../calendar-date';
import type { SignablePhotoRef } from '../files/image-url';
import { photoRefJson } from '../files/queries';
import { privateColumns } from '../wardrobe/private-fields';
import type { GarmentStatus } from '../../wardrobe/status';
import {
  type HousekeepingAction,
  type ItemDecision,
  type MergedPair,
  PROPOSAL_EXPIRY_DAYS,
  type ProposalOutcome,
  type ProposalReading,
  type ProposalState,
  REPROPOSE_BLOCK_DAYS,
} from '../../wardrobe/housekeeping';
import {
  type LineDecision,
  type LineOp,
  type LineOf,
  type LiveProfile,
  type ProfileLine,
  type ProfileLineField,
  lineSubject,
} from '../../wardrobe/profile-lines';
import { brandKey } from '../../wardrobe/brands';
import type {
  AvoidableMaterial,
  BudgetBand,
  BudgetedCategory,
  Style,
  StyleProfileFields,
  WarmthTendency,
} from '../../wardrobe/style';
import type { GarmentColor } from '../../wardrobe/properties';
import { brandSizesSql, type BrandSize } from '../sizes/queries';
import { styleProfileSql } from '../style/queries';
import { EMPTY_STYLE_PROFILE } from '../style/validation';
import { type AgentLabel, agentLabelSql, OWNER_READS } from '../write-origin';

/**
 * housekeeping_proposal's statements (#1384; src/web/housekeeping/
 * AGENTS.md). The writers run inside transitionProposal's ownerTransaction
 * and trust their `ownerId`; every read is the owner's own, so another
 * user's id matches nothing (the caller's NotFound).
 */

/** A proposal's age past which a pending one reads `expired`, judged by the statement's `now()`. */
const expiredSql = sql<boolean>`(${housekeepingProposal.status} = 'pending' and ${housekeepingProposal.createdAt} <= now() - make_interval(days => ${PROPOSAL_EXPIRY_DAYS}::int))`;

/** The status every surface reads: `expired` for a pending one past its days. */
const readingSql = sql<ProposalReading>`case when ${expiredSql} then 'expired' else ${housekeepingProposal.status} end`;

/** A pending proposal still waiting on the owner. */
const livePendingSql = sql`(${housekeepingProposal.status} = 'pending' and not ${expiredSql})`;

/**
 * A bought proposal's purchase as the agent proposed it (#1384 PR C2; the
 * item's columns): the price paid in its currency (none: not said), the
 * day (none: the day the owner confirms), and whether the garment the item
 * replaces is archived too. The owner's confirm may change each.
 */
export interface ProposedPurchase {
  pricePaid: string | null;
  paidCurrency: string | null;
  boughtOn: IsoDate | null;
  archiveReplaced: boolean;
}

/** The item's purchase as a json object, null on an item of another action (price_paid as text: '49.90', never 49.9). */
const purchaseJsonSql = sql`case when ${housekeepingProposalItem.action} = 'bought' then json_build_object(
  'pricePaid', ${housekeepingProposalItem.pricePaid}::text,
  'paidCurrency', ${housekeepingProposalItem.paidCurrency},
  'boughtOn', ${housekeepingProposalItem.boughtOn},
  'archiveReplaced', ${housekeepingProposalItem.archiveReplaced}
) end`;

/** One garment of a proposal as the page and the API read it: live, with the garment as it is now. */
export interface ProposalItemRow {
  /** The item's place in the agent's order, its address (a merge's `/merges/:item`). */
  position: number;
  garmentId: number;
  name: string | null;
  category: string;
  /** The garment's status now: the page ticks only what is still in the closet. */
  garmentStatus: GarmentStatus;
  photo: SignablePhotoRef | null;
  intoGarmentId: number | null;
  /** A merge: the garment kept, as it is now (its item goes with it). */
  into: { name: string | null; category: string } | null;
  /**
   * A bought item: the purchase proposed, and the closet garment the item
   * replaces as it is now (null without one).
   */
  purchase:
    | (ProposedPurchase & {
        replaces: {
          name: string | null;
          category: string;
          status: GarmentStatus;
        } | null;
      })
    | null;
  decision: ItemDecision | null;
}

/** A proposal as every surface reads it; instants are ISO strings (JSON). */
export interface ProposalRow {
  id: number;
  action: HousekeepingAction;
  reason: string;
  status: ProposalReading;
  dismissReason: string | null;
  /** The proposing agent: its token's name, or "Agent" once the token is gone. */
  agent: AgentLabel;
  createdAt: string;
  /** When it reads `expired`, if still pending then. */
  expiresAt: string;
  decidedAt: string | null;
  outcome: ProposalOutcome | null;
  /** In the agent's order; a garment deleted (or merged away) since has left (its item cascaded). */
  items: ProposalItemRow[];
  /** A profile proposal's lines, in the agent's order (never cascaded); none on another action. */
  lines: ProposalLineRow[];
}

/**
 * A profile proposal's line as stored (#1492; housekeeping_proposal_line):
 * its columns as JSON, the ceiling as text ('80.00', never 80). Read as a
 * ProfileLine by profileLineOf.
 */
export interface ProposalLineRow {
  position: number;
  field: ProfileLineField;
  subject: string | null;
  op: LineOp | null;
  value: string | null;
  ceiling: string | null;
  brand: string | null;
  size: string | null;
  note: string | null;
  decision: LineDecision | null;
}

const lineJsonSql = sql`json_build_object(
  'position', ${housekeepingProposalLine.position},
  'field', ${housekeepingProposalLine.field},
  'subject', ${housekeepingProposalLine.subject},
  'op', ${housekeepingProposalLine.op},
  'value', ${housekeepingProposalLine.value},
  'ceiling', ${housekeepingProposalLine.ceiling}::text,
  'brand', ${housekeepingProposalLine.brand},
  'size', ${housekeepingProposalLine.size},
  'note', ${housekeepingProposalLine.note},
  'decision', ${housekeepingProposalLine.decision}
)`;

/** The lines of the proposal the enclosing statement reads, in the agent's order. */
const linesSql = sql<ProposalLineRow[]>`(
  select coalesce(json_agg(${lineJsonSql} order by ${housekeepingProposalLine.position}), '[]')
  from ${housekeepingProposalLine}
  where ${eq(housekeepingProposalLine.proposalId, housekeepingProposal.id)}
)`;

/** A line's columns beyond its field and subject (lineSubject); those it does not name stay null. */
type LineValueColumns = Partial<
  Pick<ProposalLineRow, 'op' | 'value' | 'ceiling' | 'brand' | 'size' | 'note'>
>;

/** How one field's lines are stored. */
interface LineStorage<F extends ProfileLineField> {
  /**
   * The stored row as the line: the line's checks
   * (housekeeping_proposal_line_*_check) hold each field's columns to its
   * shape and sets, so a cast only names what the row is.
   */
  read(row: ProposalLineRow): LineOf<F>;
  columns(line: LineOf<F>): LineValueColumns;
}

// A set line's value is its subject (the key), so it stores only its op.
const setColumns = ({ op }: { op: LineOp }) => ({ op });
const scalarColumns = ({ value }: { value: string | null }) => ({ value });

/** Keyed as profile-lines.ts's LINE_FIELDS: a new field is a type error until it is stored. */
const LINE_STORAGE: { [F in ProfileLineField]: LineStorage<F> } = {
  styles: {
    read: (row) => ({
      field: 'styles',
      op: row.op!,
      value: row.subject as Style,
    }),
    columns: setColumns,
  },
  palette: {
    read: (row) => ({
      field: 'palette',
      op: row.op!,
      value: row.subject as GarmentColor,
    }),
    columns: setColumns,
  },
  avoidedMaterials: {
    read: (row) => ({
      field: 'avoidedMaterials',
      op: row.op!,
      value: row.subject as AvoidableMaterial,
    }),
    columns: setColumns,
  },
  budget: {
    read: (row) => ({ field: 'budget', value: row.value as BudgetBand | null }),
    columns: scalarColumns,
  },
  warmthTendency: {
    read: (row) => ({
      field: 'warmthTendency',
      value: row.value as WarmthTendency | null,
    }),
    columns: scalarColumns,
  },
  notes: {
    read: (row) => ({ field: 'notes', value: row.value }),
    columns: scalarColumns,
  },
  categoryBudget: {
    read: (row) => ({
      field: 'categoryBudget',
      category: row.subject as BudgetedCategory,
      ceiling: row.ceiling,
    }),
    columns: ({ ceiling }) => ({ ceiling }),
  },
  brandSize: {
    read: (row) => ({
      field: 'brandSize',
      brand: row.brand!,
      size: row.size,
      note: row.note,
    }),
    columns: ({ brand, size, note }) => ({ brand, size, note }),
  },
};

/** The field's storage, typed by the field (profile-lines.ts's rulesOf). */
function storageOf<F extends ProfileLineField>(field: F): LineStorage<F> {
  return LINE_STORAGE[field];
}

/** A stored line as the change it proposes. */
export function profileLineOf(row: ProposalLineRow): ProfileLine {
  return storageOf(row.field).read(row);
}

/** A line's columns as stored: its field, its key and its value columns, the rest null. */
function lineColumns(line: ProfileLine) {
  return {
    field: line.field,
    subject: lineSubject(line),
    ...storageOf(line.field).columns(line),
  };
}

const itemsSql = sql<ProposalItemRow[]>`(
  select coalesce(json_agg(json_build_object(
    'position', ${housekeepingProposalItem.position},
    'garmentId', ${garment.id},
    'name', ${garment.name},
    'category', ${garment.category},
    'garmentStatus', ${garment.status},
    'photo', ${photoRefJson},
    'intoGarmentId', ${housekeepingProposalItem.intoGarmentId},
    'into', (
      select json_build_object('name', kept.name, 'category', kept.category)
      from ${garment} kept where kept.id = ${housekeepingProposalItem.intoGarmentId}
    ),
    'purchase', (${purchaseJsonSql})::jsonb || jsonb_build_object('replaces', (
      select json_build_object('name', replaced.name, 'category', replaced.category, 'status', replaced.status)
      from ${garment} replaced
      where replaced.id = ${garment.replacesGarmentId} and replaced.owner_id = ${garment.ownerId}
    )),
    'decision', ${housekeepingProposalItem.decision}
  ) order by ${housekeepingProposalItem.position}), '[]')
  from ${housekeepingProposalItem}
  inner join ${garment} on ${eq(garment.id, housekeepingProposalItem.garmentId)}
  left join ${file} on ${eq(file.id, garment.photoId)}
  where ${eq(housekeepingProposalItem.proposalId, housekeepingProposal.id)}
)`;

const proposalJson = sql`json_build_object(
  'id', ${housekeepingProposal.id},
  'action', ${housekeepingProposal.action},
  'reason', ${housekeepingProposal.reason},
  'status', ${readingSql},
  'dismissReason', ${housekeepingProposal.dismissReason},
  'agent', ${agentLabelSql(housekeepingProposal.tokenId, OWNER_READS, sql`true`)},
  'createdAt', ${housekeepingProposal.createdAt},
  'expiresAt', ${housekeepingProposal.createdAt} + make_interval(days => ${PROPOSAL_EXPIRY_DAYS}::int),
  'decidedAt', ${housekeepingProposal.decidedAt},
  'outcome', ${housekeepingProposal.outcome},
  'items', ${itemsSql},
  'lines', ${linesSql}
)`;

/** The owner's style profile (none: the empty one) and brand sizes by brandKey, as a profile line is judged against them. */
function liveProfile(
  profile: StyleProfileFields | null,
  brands: readonly BrandSize[],
): LiveProfile {
  return {
    profile: profile ?? EMPTY_STYLE_PROFILE,
    brands: new Map(brands.map((row) => [brandKey(row.brand), row])),
  };
}

/** The owner's proposal `id`, or undefined (unknown, or another's). One statement. */
export async function proposalOf(
  db: Queryable,
  ownerId: number,
  id: number,
): Promise<ProposalRow | undefined> {
  const { proposal } = await selectScalars(db, {
    proposal: sql<ProposalRow | null>`(
      select ${proposalJson} from ${housekeepingProposal}
      where ${and(eq(housekeepingProposal.id, id), eq(housekeepingProposal.ownerId, ownerId))}
    )`,
  });
  return proposal ?? undefined;
}

/**
 * proposalOf with the owner's style profile and brand sizes as they are
 * now, in the same statement: the proposal's page, which shows each
 * profile line against the live value.
 */
export async function proposalWithLive(
  db: Queryable,
  ownerId: number,
  id: number,
): Promise<{ row: ProposalRow; live: LiveProfile } | undefined> {
  const { proposal, profile, brands } = await selectScalars(db, {
    proposal: sql<ProposalRow | null>`(
      select ${proposalJson} from ${housekeepingProposal}
      where ${and(eq(housekeepingProposal.id, id), eq(housekeepingProposal.ownerId, ownerId))}
    )`,
    profile: styleProfileSql(ownerId),
    brands: brandSizesSql(ownerId),
  });
  return proposal
    ? { row: proposal, live: liveProfile(profile, brands) }
    : undefined;
}

/** The owner's style profile and brand sizes, read under the owner lock by a profile proposal's confirm. One statement. */
export async function liveProfileOf(
  tx: Queryable,
  ownerId: number,
): Promise<LiveProfile> {
  const { profile, brands } = await selectScalars(tx, {
    profile: styleProfileSql(ownerId),
    brands: brandSizesSql(ownerId),
  });
  return liveProfile(profile, brands);
}

/**
 * A page of the owner's proposals, newest first (id keyset, `before`
 * exclusive): `limit + 1` rows, so the caller knows there is a next.
 */
export async function proposalPage(
  db: Queryable,
  ownerId: number,
  page: { before: number | undefined; limit: number },
): Promise<ProposalRow[]> {
  const { proposals } = await selectScalars(db, {
    proposals: sql<ProposalRow[]>`(
      select coalesce(json_agg(page.proposal order by page.id desc), '[]')
      from (
        select ${housekeepingProposal.id} as id, ${proposalJson} as proposal
        from ${housekeepingProposal}
        where ${and(
          eq(housekeepingProposal.ownerId, ownerId),
          page.before === undefined
            ? undefined
            : sql`${housekeepingProposal.id} < ${page.before}`,
        )}
        order by ${housekeepingProposal.id} desc
        limit ${page.limit + 1}
      ) page
    )`,
  });
  return proposals;
}

/** The owner's proposals still waiting on them, as Today's row reads them. */
export interface PendingProposals {
  count: number;
  /**
   * The newest: the row names its action and links it while it is the
   * only one; `garments` its items left, `lines` a profile proposal's.
   */
  newest: {
    id: number;
    action: HousekeepingAction;
    garments: number;
    lines: number;
  };
}

/**
 * The owner's live pending proposals (an expired one is not), null for
 * none: a scalar of Today's one statement (todayFor's `housekeeping`,
 * src/web/today/today.ts). `garments` counts the items left, as the
 * list's "Archive 3 garments" does; `lines` a profile proposal's lines.
 */
export function pendingProposalsSql(
  ownerId: number,
): SQL<PendingProposals | null> {
  return sql<PendingProposals | null>`(
    select case when count(*) = 0 then null else json_build_object(
      'count', count(*)::int,
      'newest', (array_agg(json_build_object(
        'id', ${housekeepingProposal.id},
        'action', ${housekeepingProposal.action},
        'garments', (
          select count(*)::int from ${housekeepingProposalItem}
          where ${eq(housekeepingProposalItem.proposalId, housekeepingProposal.id)}
        ),
        'lines', (
          select count(*)::int from ${housekeepingProposalLine}
          where ${eq(housekeepingProposalLine.proposalId, housekeepingProposal.id)}
        )
      ) order by ${housekeepingProposal.id} desc))[1]
    ) end
    from ${housekeepingProposal}
    where ${eq(housekeepingProposal.ownerId, ownerId)} and ${livePendingSql}
  )`;
}

/**
 * What became of one garment of a proposal the owner decided, or that
 * expired: its item's decision (a merged pair `done`), or the proposal's
 * own word for those it left undecided.
 */
export type ItemOutcome = ItemDecision | 'dismissed' | 'expired';

/**
 * A profile proposal's line as the agent's feedback and the API tell it:
 * its field, a set line's `op` and `value`, a scalar's `value` (null:
 * cleared), a category line's `category` and `ceiling`, a brand line's
 * `brand`, `size` and `note`; the rest null.
 */
export interface LineChange {
  field: ProfileLineField;
  op: LineOp | null;
  value: string | null;
  category: BudgetedCategory | null;
  ceiling: string | null;
  brand: string | null;
  size: string | null;
  note: string | null;
}

const NO_CHANGE = {
  op: null,
  value: null,
  category: null,
  ceiling: null,
  brand: null,
  size: null,
  note: null,
} as const satisfies Omit<LineChange, 'field'>;

/** A stored line as the change it tells (LineChange): the line's own keys, the rest null. */
export function lineChangeOf(row: ProposalLineRow): LineChange {
  return { ...NO_CHANGE, ...profileLineOf(row) };
}

/** A profile proposal's line as the agent's feedback tells it: the change, and what became of it. */
export type LineFeedback = LineChange & {
  outcome: LineDecision | 'dismissed' | 'expired';
};

/** A decided or expired proposal as the agent's feedback tells it (get_suggestion_feedback's `housekeeping`). */
export interface HousekeepingFeedback {
  proposalId: number;
  action: HousekeepingAction;
  status: Exclude<ProposalReading, 'pending'>;
  /** The owner's word on a dismissal; null without one. */
  dismissReason: string | null;
  items: {
    garmentId: number;
    name: string | null;
    intoGarmentId: number | null;
    outcome: ItemOutcome;
  }[];
  /** A profile proposal's lines, in the agent's order (every one decided by a confirm); none on another action. */
  lines: LineFeedback[];
  /** When it was decided, or when it expired. */
  at: string;
}

/** When a proposal left pending: its decision, or its expiry. */
const settledAtSql = sql`coalesce(${housekeepingProposal.decidedAt}, ${housekeepingProposal.createdAt} + make_interval(days => ${PROPOSAL_EXPIRY_DAYS}::int))`;

/**
 * The owner's proposals decided or expired after `since` (any time when
 * null), oldest first, each garment with its outcome (#1384): a scalar of
 * readSuggestionFeedback's one statement (src/web/wishlist/feedback.ts),
 * whose cursor and margin it shares. A garment deleted since has left its
 * proposal (its item cascaded); a merge's pairs merged come from its
 * outcome, in their place.
 */
export function housekeepingFeedbackSql(
  ownerId: number,
  since: SQL,
): SQL<HousekeepingFeedback[]> {
  return sql<HousekeepingFeedback[]>`(
    select coalesce(json_agg(json_build_object(
      'proposalId', ${housekeepingProposal.id},
      'action', ${housekeepingProposal.action},
      'status', ${readingSql},
      'dismissReason', ${housekeepingProposal.dismissReason},
      'items', (
        select coalesce(json_agg(told.item order by told.position), '[]')
        from (
          select ${housekeepingProposalItem.position} as position, json_build_object(
            'garmentId', ${garment.id},
            'name', ${garment.name},
            'intoGarmentId', ${housekeepingProposalItem.intoGarmentId},
            'outcome', coalesce(${housekeepingProposalItem.decision}, case ${housekeepingProposal.status}
              when 'dismissed' then 'dismissed'
              else 'expired'
            end)
          ) as item
          from ${housekeepingProposalItem}
          inner join ${garment} on ${eq(garment.id, housekeepingProposalItem.garmentId)}
          where ${eq(housekeepingProposalItem.proposalId, housekeepingProposal.id)}
          union all
          select (pair->>'position')::int, json_build_object(
            'garmentId', (pair->>'garmentId')::int,
            'name', pair->>'name',
            'intoGarmentId', (pair->>'intoGarmentId')::int,
            'outcome', 'done'
          )
          from jsonb_array_elements(coalesce(${housekeepingProposal.outcome}->'merged', '[]'::jsonb)) pair
        ) told
      ),
      'lines', (
        select coalesce(json_agg(json_build_object(
          'field', ${housekeepingProposalLine.field},
          'op', ${housekeepingProposalLine.op},
          'value', case when ${housekeepingProposalLine.op} is null then ${housekeepingProposalLine.value} else ${housekeepingProposalLine.subject} end,
          'category', case when ${housekeepingProposalLine.field} = 'categoryBudget' then ${housekeepingProposalLine.subject} end,
          'ceiling', ${housekeepingProposalLine.ceiling}::text,
          'brand', ${housekeepingProposalLine.brand},
          'size', ${housekeepingProposalLine.size},
          'note', ${housekeepingProposalLine.note},
          'outcome', coalesce(${housekeepingProposalLine.decision}, case ${housekeepingProposal.status}
            when 'dismissed' then 'dismissed'
            else 'expired'
          end)
        ) order by ${housekeepingProposalLine.position}), '[]')
        from ${housekeepingProposalLine}
        where ${eq(housekeepingProposalLine.proposalId, housekeepingProposal.id)}
      ),
      'at', ${settledAtSql}
    ) order by ${settledAtSql}, ${housekeepingProposal.id}), '[]')
    from ${housekeepingProposal}
    where ${eq(housekeepingProposal.ownerId, ownerId)}
      and (${housekeepingProposal.status} <> 'pending' or ${expiredSql})
      and (${since} is null or ${settledAtSql} > ${since})
  )`;
}

/** A garment named in a proposal the propose checks refused it for. */
export interface NamedGarment {
  id: number;
  name: string | null;
}

/** What a new proposal is judged against, read in one statement under the owner lock. */
export interface ProposeChecks {
  /**
   * The ids named that are the owner's garments, with what the merge rule
   * reads (mergeRefusal: the owner's own notes, an owner-only path).
   */
  garments: (NamedGarment & {
    status: GarmentStatus;
    category: string;
    notes: string | null;
    /** A wishlist item's replaced garment's status, null without one (a bought's `archiveReplaced`). */
    replacesStatus: GarmentStatus | null;
  })[];
  /** The owner's proposals still waiting on them. */
  pending: number;
  /** Of the ids named, those in one of them, on either side of a merge pair. */
  inPending: NamedGarment[];
  /**
   * Of the ids named, those the owner said no to in the last
   * REPROPOSE_BLOCK_DAYS: in a proposal they dismissed, or unticked on one
   * they confirmed.
   */
  refused: NamedGarment[];
}

/**
 * The ids' garments named by the items `itemWhere` keeps (an alias-free
 * subquery over the item table): as the item's garment, or with
 * `intoToo` as a merge's kept garment too.
 */
function namedIn(
  ids: readonly number[],
  itemWhere: SQL,
  intoToo = false,
): SQL<NamedGarment[]> {
  const names = intoToo
    ? sql`${garment.id} in (${housekeepingProposalItem.garmentId}, ${housekeepingProposalItem.intoGarmentId})`
    : sql`${housekeepingProposalItem.garmentId} = ${garment.id}`;
  return sql<NamedGarment[]>`(
    select coalesce(json_agg(json_build_object('id', ${garment.id}, 'name', ${garment.name}) order by ${garment.id}), '[]')
    from ${garment}
    where ${garment.id} = any(${sql.param([...ids])}::int[])
      and exists (
        select 1 from ${housekeepingProposalItem}
        inner join ${housekeepingProposal} on ${eq(housekeepingProposal.id, housekeepingProposalItem.proposalId)}
        where ${names} and ${itemWhere}
      )
  )`;
}

export async function proposeChecks(
  tx: Queryable,
  ownerId: number,
  ids: readonly number[],
): Promise<ProposeChecks> {
  const owner = eq(housekeepingProposal.ownerId, ownerId);
  const blockStart = sql`now() - make_interval(days => ${REPROPOSE_BLOCK_DAYS}::int)`;
  return selectScalars(tx, {
    garments: sql<ProposeChecks['garments']>`(
      select coalesce(json_agg(json_build_object('id', ${garment.id}, 'name', ${garment.name}, 'status', ${garment.status}, 'category', ${garment.category}, 'notes', ${privateColumns('OWN').notes}, 'replacesStatus', (
        select replaced.status from ${garment} replaced
        where replaced.id = ${garment.replacesGarmentId} and replaced.owner_id = ${ownerId}
      )) order by ${garment.id}), '[]')
      from ${garment}
      where ${garment.id} = any(${sql.param([...ids])}::int[]) and ${eq(garment.ownerId, ownerId)}
    )`,
    pending: sql<number>`(
      select count(*)::int from ${housekeepingProposal}
      where ${owner} and ${livePendingSql}
    )`,
    inPending: namedIn(ids, sql`${owner} and ${livePendingSql}`, true),
    refused: namedIn(
      ids,
      sql`${owner} and ${housekeepingProposal.decidedAt} > ${blockStart} and (
        ${housekeepingProposal.status} = 'dismissed'
        or ${housekeepingProposalItem.decision} = 'unticked'
      )`,
    ),
  });
}

/** A line's key: its field and subject (lineSubject). */
export interface LineKey {
  field: ProfileLineField;
  subject: string | null;
}

/** What a new profile proposal is judged against, read in one statement under the owner lock. */
export interface ProfileChecks {
  /** The profile and brand sizes now: a line that changes nothing is dropped. */
  live: LiveProfile;
  /** The owner's proposals still waiting on them. */
  pending: number;
  /** Of the keys named, those in a line of a pending proposal. */
  inPending: LineKey[];
  /**
   * Of the keys named, those the owner said no to in the last
   * REPROPOSE_BLOCK_DAYS: a line of a proposal they dismissed, or one they
   * unticked on a confirm (a line written or already so blocks nothing).
   */
  refused: LineKey[];
}

/** The keys among `keys` held by a line of the owner's proposals `where` keeps. */
function linesNamedIn(keys: readonly LineKey[], where: SQL): SQL<LineKey[]> {
  const line = housekeepingProposalLine;
  return sql<LineKey[]>`(
    select coalesce(json_agg(distinct jsonb_build_object('field', ${line.field}, 'subject', ${line.subject})), '[]')
    from ${line}
    inner join ${housekeepingProposal} on ${eq(housekeepingProposal.id, line.proposalId)}
    where ${where} and exists (
      select 1 from unnest(
        ${sql.param(keys.map((key) => key.field))}::text[],
        ${sql.param(keys.map((key) => key.subject))}::text[]
      ) as asked(field, subject)
      where asked.field = ${line.field} and asked.subject is not distinct from ${line.subject}
    )
  )`;
}

export async function proposeProfileChecks(
  tx: Queryable,
  ownerId: number,
  keys: readonly LineKey[],
): Promise<ProfileChecks> {
  const owner = eq(housekeepingProposal.ownerId, ownerId);
  const blockStart = sql`now() - make_interval(days => ${REPROPOSE_BLOCK_DAYS}::int)`;
  const { profile, brands, pending, inPending, refused } = await selectScalars(
    tx,
    {
      profile: styleProfileSql(ownerId),
      brands: brandSizesSql(ownerId),
      pending: sql<number>`(
        select count(*)::int from ${housekeepingProposal}
        where ${owner} and ${livePendingSql}
      )`,
      inPending: linesNamedIn(keys, sql`${owner} and ${livePendingSql}`),
      refused: linesNamedIn(
        keys,
        sql`${owner} and ${housekeepingProposal.decidedAt} > ${blockStart} and (
          ${housekeepingProposal.status} = 'dismissed'
          or ${housekeepingProposalLine.decision} = 'unticked'
        )`,
      ),
    },
  );
  return { live: liveProfile(profile, brands), pending, inPending, refused };
}

/** One item of a new proposal: an archive's garment, a merge's pair, or a bought's wishlist item and its purchase. */
export interface NewItem {
  garmentId: number;
  intoGarmentId: number | null;
  purchase?: ProposedPurchase;
}

/** Inserts a pending proposal and its items (a profile proposal: its lines), in the agent's order; answers its id. */
export async function insertProposal(
  tx: Queryable,
  proposal: {
    ownerId: number;
    tokenId: number;
    action: HousekeepingAction;
    reason: string;
    items: readonly NewItem[];
    /** A profile proposal's, in place of items. */
    lines?: readonly ProfileLine[];
  },
): Promise<number> {
  const [row] = await tx
    .insert(housekeepingProposal)
    .values({
      ownerId: proposal.ownerId,
      tokenId: proposal.tokenId,
      action: proposal.action,
      reason: proposal.reason,
    })
    .returning({ id: housekeepingProposal.id });
  if (proposal.lines?.length) {
    await tx.insert(housekeepingProposalLine).values(
      proposal.lines.map((line, position) => ({
        proposalId: row.id,
        action: proposal.action,
        position,
        ...lineColumns(line),
      })),
    );
    return row.id;
  }
  await tx.insert(housekeepingProposalItem).values(
    proposal.items.map((item, position) => ({
      proposalId: row.id,
      action: proposal.action,
      position,
      garmentId: item.garmentId,
      intoGarmentId: item.intoGarmentId,
      ...(item.purchase && {
        pricePaid: item.purchase.pricePaid,
        paidCurrency: item.purchase.paidCurrency,
        boughtOn: item.purchase.boughtOn,
        archiveReplaced: item.purchase.archiveReplaced,
      }),
    })),
  );
  return row.id;
}

/** A proposal as its move is judged, held FOR UPDATE until the transaction ends. */
export interface LockedProposal extends ProposalState {
  action: HousekeepingAction;
  tokenId: number | null;
  /** Its items' garments now (a deleted one has left with its item). */
  garmentIds: number[];
  /** A bought's purchase as proposed (its one item's); null on another action, or once its item has gone. */
  purchase: ProposedPurchase | null;
  /** A profile proposal's lines; none on another action. */
  lines: ProposalLineRow[];
}

/**
 * The owner's proposal `id` locked, its expiry judged by the transaction's
 * `now()`; undefined for an unknown id or another's. Its items are read
 * with it: no writer touches them but this proposal's moves, which wait on
 * this lock (a garment's delete may still take one, which the archive then
 * does not find).
 */
export async function lockProposal(
  tx: Queryable,
  ownerId: number,
  id: number,
): Promise<LockedProposal | undefined> {
  const [row] = await tx
    .select({
      status: housekeepingProposal.status,
      expired: expiredSql,
      action: housekeepingProposal.action,
      tokenId: housekeepingProposal.tokenId,
      garmentIds: sql<number[]>`array(
        select ${housekeepingProposalItem.garmentId} from ${housekeepingProposalItem}
        where ${housekeepingProposalItem.proposalId} = ${housekeepingProposal.id}
        order by ${housekeepingProposalItem.position}
      )`,
      purchase: sql<ProposedPurchase | null>`(
        select ${purchaseJsonSql} from ${housekeepingProposalItem}
        where ${housekeepingProposalItem.proposalId} = ${housekeepingProposal.id}
        order by ${housekeepingProposalItem.position} limit 1
      )`,
      lines: linesSql,
    })
    .from(housekeepingProposal)
    .where(
      and(
        eq(housekeepingProposal.id, id),
        eq(housekeepingProposal.ownerId, ownerId),
      ),
    )
    .for('update');
  return row;
}

/**
 * A confirm's write: each item's decision (archived, no longer in the
 * closet, or else unticked) and the proposal confirmed with its outcome,
 * guarded by the status lockProposal judged (a failed guard throws: a
 * writer skipped the lock).
 */
export async function writeConfirm(
  tx: Queryable,
  id: number,
  decided: { archived: readonly number[]; notInCloset: readonly number[] },
  outcome: ProposalOutcome,
): Promise<void> {
  await tx.execute(sql`
    update ${housekeepingProposalItem}
    set decision = case
      when garment_id = any(${sql.param([...decided.archived])}::int[]) then 'done'
      when garment_id = any(${sql.param([...decided.notInCloset])}::int[]) then 'not_in_closet'
      else 'unticked'
    end
    where ${eq(housekeepingProposalItem.proposalId, id)}`);
  await decide(tx, id, { status: 'confirmed', outcome });
}

/**
 * A bought proposal's confirm (#1384 PR C2): its item's decision (bought,
 * or `not_on_wishlist`: bought already, or otherwise off the wishlist) and
 * the proposal confirmed, guarded as writeConfirm's.
 */
export async function writeBoughtDecided(
  tx: Queryable,
  id: number,
  decision: Extract<ItemDecision, 'done' | 'not_on_wishlist'>,
): Promise<void> {
  await tx
    .update(housekeepingProposalItem)
    .set({ decision })
    .where(eq(housekeepingProposalItem.proposalId, id));
  await decide(tx, id, { status: 'confirmed' });
}

/**
 * A profile proposal's confirm (#1492): every line's decision, and the
 * proposal confirmed, guarded as writeConfirm's.
 */
export async function writeLinesDecided(
  tx: Queryable,
  id: number,
  decisions: ReadonlyMap<number, LineDecision>,
): Promise<void> {
  await tx.execute(sql`
    update ${housekeepingProposalLine}
    set decision = decided.decision
    from unnest(
      ${sql.param([...decisions.keys()])}::int[],
      ${sql.param([...decisions.values()])}::text[]
    ) as decided(position, decision)
    where ${eq(housekeepingProposalLine.proposalId, id)}
      and ${housekeepingProposalLine.position} = decided.position`);
  await decide(tx, id, { status: 'confirmed' });
}

/** A dismissal's write, guarded as writeConfirm's. */
export async function writeDismiss(
  tx: Queryable,
  id: number,
  reason: string | null,
): Promise<void> {
  await decide(tx, id, { status: 'dismissed', dismissReason: reason });
}

/**
 * A merge pair as the owner's review finds it before the merge, read
 * without a lock (mergeProposedPair judges it again under the lock): the
 * proposal, its pair at `position` (null once its item has gone: merged,
 * or a garment deleted), and the pair as merged, if it was.
 */
export interface PairLookup {
  action: HousekeepingAction;
  status: ProposalReading;
  pair: {
    garmentId: number;
    intoGarmentId: number;
    decision: ItemDecision | null;
  } | null;
  merged: MergedPair | null;
}

/** The owner's proposal `id` and its pair at `position`, or undefined (unknown, or another's). One statement. */
export async function proposalPair(
  db: Queryable,
  ownerId: number,
  id: number,
  position: number,
): Promise<PairLookup | undefined> {
  const [row] = await db
    .select({
      action: housekeepingProposal.action,
      status: readingSql,
      pair: sql<PairLookup['pair']>`(
        select json_build_object('garmentId', ${housekeepingProposalItem.garmentId}, 'intoGarmentId', ${housekeepingProposalItem.intoGarmentId}, 'decision', ${housekeepingProposalItem.decision})
        from ${housekeepingProposalItem}
        where ${and(
          eq(housekeepingProposalItem.proposalId, housekeepingProposal.id),
          eq(housekeepingProposalItem.position, position),
        )}
      )`,
      merged: sql<MergedPair | null>`(
        select pair from jsonb_array_elements(coalesce(${housekeepingProposal.outcome}->'merged', '[]'::jsonb)) pair
        where (pair->>'position')::int = ${position}
      )`,
    })
    .from(housekeepingProposal)
    .where(
      and(
        eq(housekeepingProposal.id, id),
        eq(housekeepingProposal.ownerId, ownerId),
      ),
    );
  return row;
}

/**
 * Under the proposal's lock (lockProposal): the pair's decision so far,
 * and how many other pairs still wait (none: this one is the last).
 */
export async function pairWaiting(
  tx: Queryable,
  id: number,
  position: number,
): Promise<{ decision: ItemDecision | null; othersWaiting: number }> {
  const { decision, othersWaiting } = await selectScalars(tx, {
    decision: sql<ItemDecision | null>`(
      select ${housekeepingProposalItem.decision} from ${housekeepingProposalItem}
      where ${and(eq(housekeepingProposalItem.proposalId, id), eq(housekeepingProposalItem.position, position))}
    )`,
    othersWaiting: sql<number>`(
      select count(*)::int from ${housekeepingProposalItem}
      where ${eq(housekeepingProposalItem.proposalId, id)}
        and ${housekeepingProposalItem.position} <> ${position}
        and ${housekeepingProposalItem.decision} is null
    )`,
  });
  return { decision, othersWaiting };
}

/** A pair the merge rule refused at the owner's review: its decision, written under the proposal's lock. */
export async function writePairRefused(
  tx: Queryable,
  id: number,
  position: number,
  decision: ItemDecision,
): Promise<void> {
  await tx
    .update(housekeepingProposalItem)
    .set({ decision })
    .where(
      and(
        eq(housekeepingProposalItem.proposalId, id),
        eq(housekeepingProposalItem.position, position),
      ),
    );
}

/**
 * A pair merged, appended to the proposal's outcome under its lock, before
 * the merge's delete of the duplicate cascades its item away.
 */
export async function writePairMerged(
  tx: Queryable,
  id: number,
  pair: MergedPair,
): Promise<void> {
  await tx.execute(sql`
    update ${housekeepingProposal}
    set outcome = jsonb_build_object('merged',
      coalesce(${housekeepingProposal.outcome}->'merged', '[]'::jsonb) || jsonb_build_array(${JSON.stringify(pair)}::jsonb))
    where ${eq(housekeepingProposal.id, id)}`);
}

/** A merge proposal's last pair decided: confirmed, its outcome as the pairs wrote it (guarded as writeConfirm's). */
export async function writeMergesDecided(
  tx: Queryable,
  id: number,
): Promise<void> {
  await decide(tx, id, { status: 'confirmed' });
}

async function decide(
  tx: Queryable,
  id: number,
  patch:
    | { status: 'confirmed'; outcome?: ProposalOutcome }
    | { status: 'dismissed'; dismissReason: string | null },
): Promise<void> {
  const written = await tx
    .update(housekeepingProposal)
    .set({ ...patch, decidedAt: sql`now()` })
    .where(
      and(
        eq(housekeepingProposal.id, id),
        eq(housekeepingProposal.status, 'pending'),
      ),
    )
    .returning({ id: housekeepingProposal.id });
  if (written.length !== 1) {
    throw new Error(`housekeeping proposal ${id} moved without its lock`);
  }
}
