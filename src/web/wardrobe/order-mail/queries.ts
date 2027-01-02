import { and, desc, eq, inArray, ne, type SQL, sql } from 'drizzle-orm';
import type { Db, Queryable } from '../../../db/client';
import {
  orderEmail,
  orderItem,
  orderMailOwner,
  user,
} from '../../../db/schema';
import { selectScalars } from '../../../db/select-scalars';
import type { IsoDate } from '../../../calendar-date';
import { isCurrency } from '../../../wardrobe/money';
import { HttpError } from '../../errors';
import { t } from '../../i18n';
import { NotFound } from '../../refusals';
import type { GrantedAccess } from '../../sharing/access';
import type { WithGarment } from '../writes';
import {
  ORDER_MAIL_ATTEMPTS,
  ORDER_MAIL_MAILBOX_STRIKES,
  type OrderEmailFailureScope,
  type OrderEmailOutcome,
  type OrderEmailStatus,
  type OrderItemEvent,
  orderItemTransition,
} from '../../../wardrobe/order-items';

/**
 * The order mail's rows (#25; src/db/schema.ts, order_email and
 * order_item). An email's row is written by the poll only: its outcome
 * (recordOrderEmail), a failed read (recordOrderEmailFailure) or parking
 * one that left the inbox (parkGoneEmails, #693). An item has one writer
 * each: recordOrderEmail, and an item's
 * one move out of pending through decideOrderItem (the review list's
 * dismissal, and the garment save's `added` inside its own transaction).
 * Every read of an item names its owner, so another user's id is a 404.
 */

/**
 * The stored owner (order_mail_owner, #976): undefined with no row (never
 * bound), `userId` null once that account was deleted, and the account's
 * current email, which the boot only compares with ORDER_MAIL_OWNER.
 */
export interface StoredOrderMailOwner {
  userId: number | null;
  email: string | null;
}

export async function storedOrderMailOwner(
  db: Db,
): Promise<StoredOrderMailOwner | undefined> {
  const [row] = await db
    .select({ userId: orderMailOwner.userId, email: user.email })
    .from(orderMailOwner)
    .leftJoin(user, eq(user.id, orderMailOwner.userId));
  return row;
}

/** What one adoption attempt found (adoptOrderMailOwner). */
export interface OrderMailOwnerAdoption {
  /** The account with the address, if any. */
  candidateId: number | null;
  /** It passed the history rule. */
  eligible: boolean;
  /** This statement wrote the row (false: ineligible, or another boot won). */
  adopted: boolean;
}

/**
 * The first binding (#976), one statement so two boots racing cannot both
 * adopt: the account `ownerEmail` names is bound only when no row exists
 * (`on conflict do nothing` on the singleton; the loser re-reads) and the
 * order mail has no history or that history is the account's alone. An
 * install that polled before keeps its emails when the owner's account is
 * deleted (only items cascade), so whoever registers the old address later
 * owns no item and is refused here. Emails with no item at all are refused
 * too: that is exactly what a deleted owner leaves, and nothing dates an
 * account (order_email names no user, `user` has no created_at), so an
 * owner who never had an item is bound by the CLI instead. `ownerEmail` is normalized, as findUserByEmail's.
 */
export async function adoptOrderMailOwner(
  db: Db,
  ownerEmail: string,
): Promise<OrderMailOwnerAdoption> {
  const { rows } = await db.execute<{
    candidateId: number | null;
    eligible: boolean;
    adopted: boolean;
  }>(sql`
    with candidate as (
      select ${user.id} as id from ${user}
      where lower(${user.email}) = ${ownerEmail}
    ),
    eligible as (
      select candidate.id from candidate
      where not exists (select 1 from ${orderEmail})
        or (
          exists (select 1 from ${orderItem} where ${orderItem.ownerId} = candidate.id)
          and not exists (select 1 from ${orderItem} where ${orderItem.ownerId} <> candidate.id)
        )
    ),
    adopted as (
      insert into ${orderMailOwner} (user_id) select id from eligible
      on conflict (singleton) do nothing
      returning user_id
    )
    select
      (select id from candidate) as "candidateId",
      exists (select 1 from eligible) as "eligible",
      exists (select 1 from adopted) as "adopted"
  `);
  return rows[0];
}

/** The binding before and after a rebind (bindOrderMailOwner). */
export interface OrderMailOwnerRebind {
  /** The row existed before. */
  wasBound: boolean;
  /** Its account then: null when never bound or deleted. */
  previousId: number | null;
  /** The account bound now; null when no account has the address. */
  boundId: number | null;
}

/**
 * The operator's rebind (`npm run order-mail:bind-owner`, #976): binds the
 * account `ownerEmail` names whatever was bound, in one statement, without
 * the adoption's history rule (the operator chose it). `ownerEmail` is
 * normalized.
 */
export async function bindOrderMailOwner(
  db: Db,
  ownerEmail: string,
): Promise<OrderMailOwnerRebind> {
  const { rows } = await db.execute<{
    wasBound: boolean;
    previousId: number | null;
    boundId: number | null;
  }>(sql`
    with previous as (select user_id from ${orderMailOwner}),
    bound as (
      insert into ${orderMailOwner} (user_id)
      select ${user.id} from ${user} where lower(${user.email}) = ${ownerEmail}
      on conflict (singleton) do update
        set user_id = excluded.user_id, bound_at = now()
      returning user_id
    )
    select
      exists (select 1 from previous) as "wasBound",
      (select user_id from previous) as "previousId",
      (select user_id from bound) as "boundId"
  `);
  return rows[0];
}

/** What a poll starts from (pollStart). */
export interface PollStart {
  /**
   * The binding still names the boot's owner: false once that account was
   * deleted, or the operator rebound it, since the boot (#976).
   */
  ownerBound: boolean;
  /**
   * The next query's `after` (inclusive): the oldest failing email's
   * arrival, so it is read again, else the newest settled one's (#693).
   */
  watermark: Date | undefined;
  /** The account's failing emails (`status = 'failed'`), oldest first. */
  failing: FailingEmail[];
}

export interface FailingEmail {
  emailId: string;
  receivedAt: Date;
  /** Reads it has failed so far (ORDER_MAIL_ATTEMPTS). */
  attempts: number;
  /** Its last failure's kind. */
  errorKind: string | null;
}

/**
 * Whether the binding still names the owner, the account's watermark and
 * its failing emails, in one statement (#173: a poll was a statement for
 * each).
 */
export async function pollStart(
  db: Db,
  ownerId: number,
  accountId: string,
): Promise<PollStart> {
  const { ownerBound, newest, failing } = await selectScalars(db, {
    ownerBound: sql<boolean>`exists(
      select 1 from ${orderMailOwner} where ${orderMailOwner.userId} = ${ownerId}
    )`,
    // As JSON: an ISO string, which Date reads (the raw row's timestamptz
    // text is not ISO).
    newest: sql<string | null>`(
      select to_json(coalesce(
        min(${orderEmail.receivedAt}) filter (where ${orderEmail.status} = 'failed'),
        max(${orderEmail.receivedAt})
      )) from ${orderEmail}
      where ${orderEmail.accountId} = ${accountId}
    )`,
    failing: sql<
      (Omit<FailingEmail, 'receivedAt'> & { receivedAt: string })[]
    >`(
      select coalesce(json_agg(
        json_build_object(
          'emailId', ${orderEmail.emailId}, 'receivedAt', ${orderEmail.receivedAt},
          'attempts', ${orderEmail.attempts}, 'errorKind', ${orderEmail.errorKind})
        order by ${orderEmail.receivedAt}
      ), '[]'::json)
      from ${orderEmail}
      where ${orderEmail.accountId} = ${accountId}
        and ${orderEmail.status} = 'failed'
    )`,
  });
  return {
    ownerBound,
    watermark: newest === null ? undefined : new Date(newest),
    failing: failing.map((email) => ({
      ...email,
      receivedAt: new Date(email.receivedAt),
    })),
  };
}

/**
 * Which of `emailIds` the account's emails are settled: decided or parked.
 * A failing one is read again.
 */
export async function processedEmailIds(
  db: Db,
  accountId: string,
  emailIds: readonly string[],
): Promise<Set<string>> {
  if (emailIds.length === 0) return new Set();
  const rows = await db
    .select({ emailId: orderEmail.emailId })
    .from(orderEmail)
    .where(
      and(
        eq(orderEmail.accountId, accountId),
        inArray(orderEmail.emailId, [...emailIds]),
        ne(orderEmail.status, 'failed'),
      ),
    );
  return new Set(rows.map((row) => row.emailId));
}

/** A product the poll found, as the review list stores it. */
export interface FoundProduct {
  productUrl: string;
  name: string | null;
  brand: string | null;
  price: string | null;
  currency: string | null;
}

/** An email as the poll addresses its row. */
export interface MailboxEmail {
  accountId: string;
  emailId: string;
  receivedAt: Date;
}

/**
 * A read of an email: its outcome, or `unsettled` when it is to be read
 * again (the failure is then recorded by recordOrderEmailFailure).
 */
export type ProcessedEmail = MailboxEmail &
  ({ outcome: OrderEmailOutcome } | { unsettled: string });

/**
 * Records one read of an email with the products it listed for `ownerId`,
 * atomically. A product the owner has listed before (pending, added or
 * dismissed) is skipped, so a confirmation and a shipping email name it
 * once; `imported` becomes `no-products` when the email listed none. How
 * many this read listed; 0 too when another run settled the email first
 * (an overlapping deploy).
 *
 * Every outcome takes a `failed` row to `decided` through this one guarded
 * upsert (upsertEmail): a failing email that succeeds on a retry, however
 * it ends, stops pinning the watermark. A decided or parked row is never
 * touched again.
 *
 * An `unsettled` read (`unsettled` is its error kind) lists what it found
 * and leaves the row `failed`, so a later read that misses one of those
 * pages cannot lose it; the row's `items` adds up over the reads.
 *
 * An email without products (untrusted, too large, none found) is one
 * insert, and an unsettled read without any writes nothing. With products,
 * one transaction of four statements (#173; it was five): the email and its
 * items in one statement (the items' insert reads the email's id from a
 * CTE, and inserts nothing when the email was settled already), then the
 * email's count and outcome, which only the items' insert can tell.
 */
export async function recordOrderEmail(
  db: Db,
  email: ProcessedEmail,
  ownerId: number,
  orderedOn: IsoDate,
  products: readonly FoundProduct[],
): Promise<number> {
  const { accountId, emailId, receivedAt } = email;
  const outcome = 'outcome' in email ? email.outcome : undefined;
  /** `imported` only when the row, `added` included, has items. */
  const decided = (added: number): SQL | undefined => {
    if (outcome === undefined) return undefined;
    const items = sql`${orderEmail.items} + ${added}::int`;
    const empty = outcome === 'imported' ? 'no-products' : outcome;
    return sql`case when ${items} > 0 then 'imported' else ${empty} end`;
  };
  const upsertEmail = (tx: Queryable) =>
    tx
      .insert(orderEmail)
      .values({
        accountId,
        emailId,
        receivedAt,
        ...('outcome' in email
          ? {
              // A new row without products has no items to have imported.
              outcome:
                email.outcome === 'imported' && products.length === 0
                  ? 'no-products'
                  : email.outcome,
            }
          : { status: 'failed' as const, errorKind: email.unsettled }),
      })
      .onConflictDoUpdate({
        target: [orderEmail.accountId, orderEmail.emailId],
        set: {
          ...(outcome !== undefined && {
            outcome: decided(0),
            status: 'decided' as const,
            errorKind: null,
            mailboxFailures: 0,
          }),
          processedAt: sql`now()`,
        },
        where: eq(orderEmail.status, 'failed'),
      })
      .returning({ id: orderEmail.id });
  if (products.length === 0) {
    if (outcome === undefined) return 0;
    // A new row has no items: an `imported` one is `no-products`.
    await upsertEmail(db);
    return 0;
  }
  return db.transaction(async (tx) => {
    const found = products.map(
      (product) =>
        sql`(${product.productUrl}::text, ${product.name}::text, ${product.brand}::text, ${product.price}::numeric, ${product.currency}::varchar)`,
    );
    const { rows } = await tx.execute<{
      emailId: number | null;
      listed: number;
    }>(sql`
      with email as (${upsertEmail(tx).getSQL()}),
      listed as (
        insert into ${orderItem}
          (owner_id, order_email_id, product_url, name, brand, price, currency, ordered_on)
        select ${ownerId}::int, email.id, found.product_url, found.name,
          found.brand, found.price, found.currency, ${orderedOn}::date
        from email,
          (values ${sql.join(found, sql`, `)})
            as found(product_url, name, brand, price, currency)
        on conflict do nothing
        returning 1
      )
      select (select id from email) as "emailId",
        (select count(*)::int from listed) as listed`);
    const [{ emailId, listed }] = rows;
    if (emailId === null) return 0;
    await tx
      .update(orderEmail)
      .set({
        items: sql`${orderEmail.items} + ${listed}::int`,
        outcome: decided(listed),
      })
      .where(eq(orderEmail.id, emailId));
    return listed;
  });
}

/** A failed read's row after it was recorded. */
export interface FailedRead {
  status: Exclude<OrderEmailStatus, 'decided'>;
  attempts: number;
  mailboxFailures: number;
}

/**
 * Records a failed read of `email` (#693, #932): an `email` failure spends
 * one attempt; a `message` one counts a strike, and ORDER_MAIL_MAILBOX_STRIKES
 * in a row spend one too. An `outage` is never recorded (poll.ts). ORDER_MAIL_ATTEMPTS attempts park it. One upsert,
 * guarded like the outcome's: undefined when another run settled the email
 * meanwhile. `errorKind` is a kind, never an error's text.
 *
 * Runs on `db`, never inside the transaction recordOrderEmail rolled back
 * for this email: in there it would be rolled back too, and the count
 * would never move.
 */
export async function recordOrderEmailFailure(
  db: Db,
  email: MailboxEmail,
  scope: Exclude<OrderEmailFailureScope, 'outage'>,
  errorKind: string,
): Promise<FailedRead | undefined> {
  const zero = sql`0`;
  const first = failedRead(scope, { attempts: zero, mailboxFailures: zero });
  const next = failedRead(scope, {
    attempts: sql`${orderEmail.attempts}`,
    mailboxFailures: sql`${orderEmail.mailboxFailures}`,
  });
  const [row] = await db
    .insert(orderEmail)
    .values({ ...email, ...first, errorKind })
    .onConflictDoUpdate({
      target: [orderEmail.accountId, orderEmail.emailId],
      set: { ...next, errorKind, processedAt: sql`now()` },
      where: eq(orderEmail.status, 'failed'),
    })
    .returning({
      status: orderEmail.status,
      attempts: orderEmail.attempts,
      mailboxFailures: orderEmail.mailboxFailures,
    });
  return row as FailedRead | undefined;
}

/**
 * The failure rule over a row's previous counts (zeros for a new row), as
 * SQL, so the insert and the update share it: whether this read spends an
 * attempt, and whether the attempts reached the budget.
 */
function failedRead(
  scope: Exclude<OrderEmailFailureScope, 'outage'>,
  old: { attempts: SQL; mailboxFailures: SQL },
): { attempts: SQL; mailboxFailures: SQL; status: SQL } {
  const spends =
    scope === 'email'
      ? sql`true`
      : sql`${old.mailboxFailures} + 1 >= ${ORDER_MAIL_MAILBOX_STRIKES}::int`;
  const attempts = sql`${old.attempts} + case when ${spends} then 1 else 0 end`;
  return {
    attempts,
    mailboxFailures: sql`case when ${spends} then 0 else ${old.mailboxFailures} + 1 end`,
    status: sql`case when ${attempts} >= ${ORDER_MAIL_ATTEMPTS}::int then 'parked' else 'failed' end`,
  };
}

/**
 * Parks the account's failing `emailIds` that left the inbox (deleted or
 * moved while failing): never read again, or the oldest would hold the
 * watermark for good. How many it parked.
 */
export async function parkGoneEmails(
  db: Db,
  accountId: string,
  emailIds: readonly string[],
): Promise<number> {
  if (emailIds.length === 0) return 0;
  const parked = await db
    .update(orderEmail)
    .set({ status: 'parked', errorKind: 'gone', processedAt: sql`now()` })
    .where(
      and(
        eq(orderEmail.accountId, accountId),
        inArray(orderEmail.emailId, [...emailIds]),
        eq(orderEmail.status, 'failed'),
      ),
    )
    .returning({ id: orderEmail.id });
  return parked.length;
}

export interface ReviewItem {
  id: number;
  productUrl: string;
  name: string | null;
  brand: string | null;
  price: string | null;
  currency: string | null;
  orderedOn: IsoDate;
}

const reviewColumns = {
  id: orderItem.id,
  productUrl: orderItem.productUrl,
  name: orderItem.name,
  brand: orderItem.brand,
  price: orderItem.price,
  currency: orderItem.currency,
  orderedOn: sql<IsoDate>`${orderItem.orderedOn}`,
};

/** The review list: `ownerId`'s pending items, the newest order first. */
export function pendingOrderItems(
  db: Db,
  ownerId: number,
): Promise<ReviewItem[]> {
  return db
    .select(reviewColumns)
    .from(orderItem)
    .where(and(eq(orderItem.ownerId, ownerId), eq(orderItem.state, 'pending')))
    .orderBy(desc(orderItem.orderedOn), desc(orderItem.id));
}

/** One of `ownerId`'s items while it is still pending. */
export async function findPendingOrderItem(
  db: Queryable,
  id: number,
  ownerId: number,
): Promise<ReviewItem | undefined> {
  const [row] = await db
    .select(reviewColumns)
    .from(orderItem)
    .where(
      and(
        eq(orderItem.id, id),
        eq(orderItem.ownerId, ownerId),
        eq(orderItem.state, 'pending'),
      ),
    );
  return row;
}

/**
 * The pending item `id` as `access` may use it: its own wardrobe's owner's.
 * A grantee finds nothing, as with an unknown id.
 */
export async function usableOrderItem(
  db: Queryable,
  id: number,
  access: GrantedAccess,
): Promise<ReviewItem | undefined> {
  return access.isOwner
    ? findPendingOrderItem(db, id, access.ownerId)
    : undefined;
}

/**
 * An order's price as the price paid, both as a form shows them: blank when
 * there is none, or its currency is one no ISO 4217 list knows (the form
 * would refuse it); a blank currency is the household's, the reader's
 * default.
 */
export function orderPricePaid({
  price,
  currency,
}: Pick<ReviewItem, 'price' | 'currency'>): {
  pricePaid: string;
  paidCurrency: string;
} {
  return price !== null && (currency === null || isCurrency(currency))
    ? { pricePaid: price, paidCurrency: currency ?? '' }
    : { pricePaid: '', paidCurrency: '' };
}

/**
 * Marks `ownerId`'s item `added` with the garment its caller's transaction
 * writes (a save, "Bought it"). Dismissed or added since the caller's page
 * was read, it is a 409 and the garment's writes roll back with it.
 */
export function addedFromOrder(id: number, ownerId: number): WithGarment {
  return async (tx, garmentId) => {
    const added = await decideOrderItem(tx, id, ownerId, {
      event: 'add',
      garmentId,
    });
    if (!added) throw new HttpError(409, t('refusal.garment.alreadyAdded'));
  };
}

/**
 * "Bought it" from the order item `id`, when one is named: addedFromOrder
 * for the wardrobe's owner; a grantee's is a 404 like an unknown id, before
 * anything is written.
 */
export function boughtFromOrder(
  id: number | undefined,
  access: GrantedAccess,
): WithGarment | undefined {
  if (id === undefined) return undefined;
  if (!access.isOwner) throw new NotFound('orderItem');
  return addedFromOrder(id, access.ownerId);
}

/**
 * Moves `ownerId`'s item `id` out of pending (orderItemTransition): `add`
 * with the garment saved from it (inside that garment's transaction),
 * `dismiss` on its own. False when it is not theirs or not pending any
 * more (dismissed meanwhile, or a second save of the same form): the one
 * guard against adding an order twice.
 */
export async function decideOrderItem(
  db: Queryable,
  id: number,
  ownerId: number,
  decision: { event: 'add'; garmentId: number } | { event: 'dismiss' },
): Promise<boolean> {
  const event: OrderItemEvent = decision.event;
  const state = orderItemTransition('pending', event);
  if (state === undefined) return false;
  const moved = await db
    .update(orderItem)
    .set({
      state,
      decidedAt: new Date(),
      ...(decision.event === 'add' && { garmentId: decision.garmentId }),
    })
    .where(
      and(
        eq(orderItem.id, id),
        eq(orderItem.ownerId, ownerId),
        eq(orderItem.state, 'pending'),
      ),
    )
    .returning({ id: orderItem.id });
  return moved.length > 0;
}
