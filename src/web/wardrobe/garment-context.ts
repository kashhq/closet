import { type SQL, sql } from 'drizzle-orm';
import type { Db } from '../../db/client';
import { selectScalars } from '../../db/select-scalars';
import type { IsoDate } from '../../calendar-date';
import { capsulesOfGarmentSql, type GarmentCapsule } from '../capsules/queries';
import {
  type AvoidedPartner,
  avoidedWithSql,
  type GoesWithInputs,
  goesWithInputsSql,
  readGoesWithInputs,
} from '../gallery/queries';
import { GARMENT_OUTFITS_SHOWN } from '../outfits/garment-outfits';
import { can, type WardrobeRole } from '../sharing/access';
import { type GarmentOutfits, outfitsWithGarmentSql } from '../outfits/queries';
import { type BrandSize, brandSizeSql } from '../sizes/queries';
import {
  type LaundryState,
  laundryStateSql,
  type WearSummary,
  wearSummarySql,
} from '../wears/queries';
import {
  type Need,
  pieceNeedsSql,
  type SuggestionContext,
  suggestionContextSql,
} from '../wishlist/inbox';
import {
  type GarmentRef,
  garmentRefSql,
  type Replacement,
  replacementsOfSql,
} from '../wishlist/queries';
import type { AgentLabel } from '../write-origin';
import { type GarmentDetail, garmentAgentSql } from './queries';
import { type RepairEntry, repairLogSql, type RepairLog } from './repairs';

/**
 * The owner's own records about a garment in their closet (#84, #150,
 * #155): never read for a grantee, whose page renders none of them, nor
 * for a wishlist item, which is not in the closet.
 */
interface OwnerRecords {
  wear: WearSummary;
  outfits: GarmentOutfits;
  avoided: AvoidedPartner[];
  repairs: RepairLog;
}

/**
 * What GET /wardrobe/:id shows beside the garment itself (garment-page.tsx).
 * What a page shows depends on where the garment is: a wishlist item has
 * no wears, washes or capsules (closet reads) and says what it replaces; a
 * closet garment lists the wishlist items that would replace it.
 * - `capsules`: the capsules row, for anything owned and a wishlist item
 *   not set aside (a capsule's piece to buy, #1454; inCapsulesRow), to
 *   anyone who sees it;
 * - `replaces`: the garment it replaces (a wishlist item's, or a bought one's);
 * - `replacedBy`: "On the wishlist", for a closet garment;
 * - `laundry`: the wash state (since the wash, last worn and how), for an
 *   owned garment to anyone with `launder` (#680: the owner and a MANAGE
 *   partner): it drives Wore today and Washed;
 * - `own`: the owner's records (OwnerRecords), the owner's alone (`own`):
 *   the wear count and cost per wear among them, never a partner's;
 * - `goesWith`: "Goes with my closet"'s inputs for a wishlist item (#18b),
 *   the owner's alone: it reads their closet and clashes;
 * - `brandSize`: the owner's size in a wishlist item's brand (#24), their
 *   body, so never read for a grantee;
 * - `suggestion`: the agent's note and the need it is a pick of, with its
 *   siblings (#333), for a suggestion; anyone who sees it reads the agent's
 *   notes (owner decision, 2026-10-05);
 * - `pieceNeeds`: the needs for a piece the owner is looking for (#1535),
 *   with their options, to anyone who sees it, as a suggestion's need is;
 * - `agent`: the agent that made it over MCP (#682), as the viewer may see
 *   it (agentLabelSql: a grantee's agent's token name is that grantee's).
 */
export interface GarmentContext {
  capsules: GarmentCapsule[];
  replaces: GarmentRef | undefined;
  replacedBy: Replacement[];
  laundry: LaundryState | undefined;
  own: OwnerRecords | undefined;
  goesWith: GoesWithInputs | undefined;
  brandSize: BrandSize | undefined;
  suggestion: SuggestionContext | undefined;
  pieceNeeds: Need[];
  agent: AgentLabel | null;
}

/** Who reads the page: the wardrobe's access, and the viewer the agent's name depends on. */
interface ContextReader {
  ownerId: number;
  role: WardrobeRole;
  viewerId: number;
}

/**
 * The garment page's reads after the garment itself, in one statement
 * (selectScalars): they share no rows, and each was its own round trip
 * until #160. Which parts are read is decided here, from the garment and
 * the access, and nowhere else: a part the page does not show for this
 * garment or requester is never read, so **owner-only data (the wear count,
 * outfits, cost, avoided pairs, the repair log, the closet and the brand
 * notes behind "Goes with my closet") is read only with `own`**, and the
 * wash state only with `launder`. A new owner-only read joins `own`, never
 * a view. Nothing is sent when no part applies (a grantee's wishlist item
 * that replaces nothing).
 */
export async function garmentContext(
  db: Db,
  garment: GarmentDetail,
  access: ContextReader,
  today: IsoDate,
): Promise<GarmentContext> {
  const row = await selectScalars(db, contextColumns(garment, access, today));
  const own = row.own && {
    ...row.own,
    // "Spent on it" is the wear line's repair sum, one figure for both.
    repairs: { entries: row.own.repairs, total: row.own.wear.repairCost },
  };
  return {
    capsules: row.capsules ?? [],
    replaces: row.replaces ?? undefined,
    replacedBy: row.replacedBy ?? [],
    laundry: laundryOf(row),
    own,
    goesWith: row.goesWith && readGoesWithInputs(row.goesWith),
    brandSize: row.brandSize ?? undefined,
    suggestion: row.suggestion ?? undefined,
    pieceNeeds: row.pieceNeeds ?? [],
    agent: row.agent ?? null,
  };
}

/**
 * The wash state as read: the owner's summary holds it, so `laundry` is
 * its own column only for a partner (contextColumns), and a garment's
 * wears are read once.
 */
function laundryOf(row: {
  own?: { wear: LaundryState } | null;
  laundry?: LaundryState | null;
}): LaundryState | undefined {
  return row.own?.wear ?? row.laundry ?? undefined;
}

/**
 * Whether the garment page shows its capsules row: owned, or a wishlist
 * item not set aside, which a capsule may hold to buy (#1454). One under a
 * need set aside shows it too, and its toggles change nothing
 * (changeMembership's insert pairs only a piece offered to style).
 */
export function inCapsulesRow(
  garment: Pick<GarmentDetail, 'status' | 'dismissedAt'>,
): boolean {
  return garment.status !== 'wishlist' || garment.dismissedAt === null;
}

/** Each part's column, or undefined where the page shows none (see above). */
function contextColumns(
  {
    id,
    status,
    replacesGarmentId,
    brand,
    suggestedAt,
    suggestionGroupId,
    madeByAgent,
    dismissedAt,
    lookingFor,
  }: GarmentDetail,
  { ownerId, role, viewerId }: ContextReader,
  today: IsoDate,
) {
  const owned = status !== 'wishlist';
  const isOwner = can(role, 'own');
  const viewer = { viewerId, ownsWardrobe: isOwner };
  const when = <T>(read: boolean, column: () => T) =>
    read ? column() : undefined;
  return {
    capsules: when(inCapsulesRow({ status, dismissedAt }), () =>
      capsulesOfGarmentSql(ownerId, id),
    ),
    replaces:
      replacesGarmentId === null
        ? undefined
        : garmentRefSql(replacesGarmentId, ownerId),
    replacedBy: when(status === 'closet', () => replacementsOfSql(id, ownerId)),
    laundry: when(owned && !isOwner && can(role, 'launder'), () =>
      laundryStateSql(id),
    ),
    own: when(owned && isOwner, () => ownerRecordsSql(ownerId, id, today)),
    goesWith: when(!owned && isOwner, () => goesWithInputsSql(ownerId, id)),
    brandSize:
      !owned && isOwner && brand ? brandSizeSql(ownerId, brand) : undefined,
    suggestion: when(suggestedAt !== null, () =>
      suggestionContextSql(ownerId, id, suggestionGroupId, viewer, role),
    ),
    pieceNeeds: when(lookingFor, () =>
      pieceNeedsSql(ownerId, id, viewer, role),
    ),
    agent: when(madeByAgent, () => garmentAgentSql(id, viewer)),
  };
}

/** OwnerRecords as ownerRecordsSql reads them: the log's entries, without their total. */
type OwnerRecordsJson = Omit<OwnerRecords, 'repairs'> & {
  repairs: RepairEntry[];
};

/** OwnerRecords as one JSON value, a column of garmentContext's statement. */
function ownerRecordsSql(
  ownerId: number,
  id: number,
  today: IsoDate,
): SQL<OwnerRecordsJson> {
  return sql<OwnerRecordsJson>`json_build_object(
    'wear', ${wearSummarySql(id, today)},
    'outfits', ${outfitsWithGarmentSql(ownerId, id, GARMENT_OUTFITS_SHOWN)},
    'avoided', ${avoidedWithSql(ownerId, id)},
    'repairs', ${repairLogSql(id)}
  )`;
}
