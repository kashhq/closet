import { Card } from '../card';
import type { Child } from 'hono/jsx';
import { needUndoIsOwners, pickUndoIsOwners } from '../../wardrobe/suggestions';
import { AgentBadge } from '../agent-badge';
import { t } from '../i18n';
import { CANDIDATE_GRID, CARD_GRID } from '../layout/columns';
import { PageShell } from '../layout/page-shell';
import { EmptyState } from '../layout/parts';
import { BoughtItLink } from './bought-it';
import type { BrandSizeLookup } from '../sizes/queries';
import { BrandSizeNote } from '../sizes/views';
import type { ViewContext } from '../view-context';
import { categoryLabel, priceLabel } from '../wardrobe/garment';
import {
  destinationParams,
  garmentUrl,
  LINK_IMPORT_PATH,
  needUrl,
  SESSIONS_PATH,
  sessionUrl,
  wardrobeUrl,
  WISHLIST_PATH,
} from '../wardrobe/urls';
import {
  TO_LOOK_FOR,
  WardrobeAddSheet,
  wardrobeBar,
  type WardrobeHeaderProps,
} from '../wardrobe/wardrobe-header';
import {
  type Inbox,
  type Need,
  type NewNeed,
  type AgentPick,
  type SetAsideRow,
} from './inbox';
import { ReviewProgress } from './review-list';
import { questionsForYou } from './round-text';
import { SessionAction } from './session-parts';
import { type InboxSession, sessionWaits } from './sessions';
import {
  type DecisionToastState,
  DecisionToastView,
  FromAgent,
  LookAgainForm,
  NeedLink,
  PriceAgainstBudget,
  ProductPhoto,
  setAsideText,
  UndoForm,
} from './suggestion-parts';

/** POST /wardrobe/wishlist/seen: "New from the agent" (markSuggestionsSeen). */
export const INBOX_SEEN_PATH = `${WISHLIST_PATH}/seen`;
/** The slot the seen POST's answer fills, out of band. */
const NEW_SLOT_ID = 'agent-new';
/** Needs a "New from the agent" line names before "and N more". */
const NEW_NAMED = 3;
/** Your wishlist's heading: the sessions' jump link lands on it. */
const OWN_ID = 'inbox-own';
const LOOKING_ID = 'inbox-looking-for';

export interface InboxModel {
  inbox: Inbox;
  /** The shared wardrobe shown; undefined for the requester's own. */
  viewOwner: number | undefined;
  /** Decisions, unlocks, session moves and "New from the agent": the owner's alone. */
  isOwner: boolean;
  /** Add and "Bought it": the owner and a MANAGE grantee (a VIEW grantee reads). */
  canEdit: boolean;
  toast: DecisionToastState | undefined;
}

const TO_WISHLIST = destinationParams({ to: 'wishlist' });

/**
 * GET /wardrobe/wishlist, the Wishlist tab as the agent's inbox (#333;
 * docs/plans/2026-10-05-muse-suggestions.md, section 4 D; a list of
 * sessions since #1397, docs/plans/2026-12-15-session-review.md, section
 * 4.4), top to bottom: Ready to buy (chosen, not bought; global, each
 * badged with its session), a card per session (readInbox's `bySession`:
 * where it stands and one move; its needs, questions and outfits are
 * reviewed on its page), "Looking for" (#1535: the owner's own items not
 * found yet), the rest of their own wishlist, the set-aside list and
 * what the agent withdrew (#1358; global, badged), and Past sessions. One
 * primary per card: Bought it, a session's Review, or its Done. One
 * markup: a phone's single column; from `lg` the cards as many as fit.
 * Your wishlist is a tap away from the sessions' heading ("Your wishlist
 * (3) ↓", an in-page link): on a phone it starts past Ready to buy and the
 * cards, about 1,200 px down on the demo. "New from the agent" is never
 * in this HTML (doc section 9): the owner's page asks for it as it loads
 * (INBOX_SEEN_PATH) and the answer fills its slot out of band. A tab root
 * (stale-while-revalidate): nothing here names the day.
 */
export function InboxPage(props: { ctx: ViewContext; model: InboxModel }) {
  const { ctx, model } = props;
  const { inbox, viewOwner, canEdit, isOwner } = model;
  // Nothing to buy or decide; what was set aside still shows, to be undone.
  const empty =
    inbox.readyToBuy.length === 0 &&
    inbox.sessions.length === 0 &&
    inbox.own.length === 0;
  const returnTo = wardrobeUrl(viewOwner, {}, WISHLIST_PATH);
  const header: WardrobeHeaderProps = {
    ctx,
    tab: 'wishlist',
    viewOwner,
    sharedWardrobes: inbox.sharedWardrobes,
    canEdit,
  };
  return (
    <PageShell
      ctx={ctx}
      name="wishlist"
      title={t('wishlist.TITLE')}
      bar={wardrobeBar(header)}
      width="wide"
      body={{ gap: 8 }}
      overlays={
        <>
          <WardrobeAddSheet {...header} />
          <DecisionToastView toast={model.toast} returnTo={returnTo} />
        </>
      }
    >
      {empty ? (
        <EmptyState
          message={t(canEdit ? 'wishlist.EMPTY' : 'wishlist.EMPTY_SHARED')}
        >
          {canEdit && <AddButtons viewOwner={viewOwner} />}
        </EmptyState>
      ) : (
        <>
          <ReadyToBuy
            rows={inbox.readyToBuy}
            brandSizes={inbox.brandSizes}
            viewOwner={viewOwner}
            canBuy={canEdit}
            withSession
          />
          <Sessions model={model} returnTo={returnTo} />
          <LookingFor model={model} />
          <OwnWishlist model={model} />
        </>
      )}
      <Collapsed
        rows={inbox.setAside}
        section="set-aside"
        summary={(count) =>
          count === 1
            ? t('agent.SET_ASIDE_ONE')
            : t('agent.SET_ASIDE_COUNT', { count })
        }
        isOwner={isOwner}
        viewOwner={viewOwner}
        returnTo={returnTo}
        withSession
      />
      <Found model={model} returnTo={returnTo} />
      <Collapsed
        rows={inbox.withdrawn}
        section="withdrawn"
        summary={(count) =>
          count === 1
            ? t('agent.WITHDRAWN_ONE')
            : t('agent.WITHDRAWN_COUNT', { count })
        }
        isOwner={isOwner}
        viewOwner={viewOwner}
        returnTo={returnTo}
        withSession
      />
      {inbox.pastSessions > 0 && (
        <a
          href={wardrobeUrl(viewOwner, {}, SESSIONS_PATH)}
          class="link text-sm self-start py-2"
          data-past-sessions={String(inbox.pastSessions)}
        >
          {t('agent.session.PAST_LINK', { count: inbox.pastSessions })}
        </a>
      )}
    </PageShell>
  );
}

/**
 * The empty wishlist's way to its first item: something not found yet, a
 * product link, or by hand. Once it has items, the header's add sheet adds more.
 */
function AddButtons({ viewOwner }: { viewOwner: number | undefined }) {
  return (
    <div class="flex flex-wrap justify-center gap-2">
      <a
        href={wardrobeUrl(viewOwner, TO_LOOK_FOR, '/wardrobe/new')}
        class="btn btn-outline btn-sm"
      >
        {t('add.LOOKING_FOR')}
      </a>
      <a
        href={wardrobeUrl(viewOwner, TO_WISHLIST, LINK_IMPORT_PATH)}
        class="btn btn-outline btn-sm"
      >
        {t('wishlist.ADD_FROM_LINK')}
      </a>
      <a
        href={wardrobeUrl(viewOwner, TO_WISHLIST, '/wardrobe/new')}
        class="btn btn-primary btn-sm"
      >
        + {t('wishlist.ADD')}
      </a>
    </div>
  );
}

export function SectionHeading(props: { id: string; text: string }) {
  return (
    <h2
      id={props.id}
      class="text-xs font-semibold uppercase tracking-wide text-muted px-1 mb-2"
    >
      {props.text}
    </h2>
  );
}

function itemName(item: { name: string | null; category: string }): string {
  return item.name ?? categoryLabel(item.category);
}

/**
 * A product as a card of a CANDIDATE_GRID: its photo and name (a link to
 * its page), the lines under them with the product link, then Bought it,
 * the card's one primary, the card's width.
 */
function ProductCard(props: {
  item: {
    id: number;
    name: string | null;
    category: string;
    sourceUrl: string | null;
    photo: AgentPick['photo'];
  };
  viewOwner: number | undefined;
  canBuy: boolean;
  /** Bought it as the solid primary (Ready to buy), else outlined (one's own wishlist). */
  primary: boolean;
  children?: Child;
  attributes?: Record<string, string>;
}) {
  const { item, viewOwner } = props;
  return (
    <li class="flex flex-col gap-1" {...props.attributes}>
      <a
        href={garmentUrl(item.id, viewOwner)}
        class="flex flex-col gap-1 no-underline"
      >
        <ProductPhoto photo={item.photo} category={item.category} alt="" />
        <span class="text-sm font-medium line-clamp-2">{itemName(item)}</span>
      </a>
      <div class="text-xs text-muted flex flex-col gap-0.5">
        {props.children}
        {item.sourceUrl && (
          // http(s) only (the column's check); a new tab, as on the garment page.
          // Its margin keeps its 44 px area clear of Bought it's on a phone (#1210).
          <a
            href={item.sourceUrl}
            target="_blank"
            rel="noopener noreferrer"
            class="link link-hover text-base-content self-start py-1 pointer-coarse:mb-3"
          >
            {t('VIEW_PRODUCT')} ↗
          </a>
        )}
      </div>
      {props.canBuy && (
        <BoughtItLink
          href={garmentUrl(item.id, viewOwner, '/bought')}
          class={`btn btn-primary btn-sm btn-block mt-auto${props.primary ? '' : ' btn-outline'}`}
        />
      )}
    </li>
  );
}

function BrandNote(props: {
  brandSizes: BrandSizeLookup | undefined;
  brand: string | null;
}) {
  return props.brandSizes ? (
    <BrandSizeNote note={props.brandSizes(props.brand)} size="text-xs" clamp />
  ) : null;
}

/**
 * Chosen picks not yet bought (owner decision on #333: the top of the
 * inbox). Global on the inbox, each need badged with its session
 * (`withSession`); a session's page shows its own.
 */
export function ReadyToBuy(props: {
  rows: Inbox['readyToBuy'];
  brandSizes: BrandSizeLookup | undefined;
  viewOwner: number | undefined;
  canBuy: boolean;
  withSession?: boolean;
}) {
  const { rows, brandSizes, viewOwner } = props;
  if (rows.length === 0) return null;
  return (
    <section aria-labelledby="inbox-ready">
      <SectionHeading id="inbox-ready" text={t('agent.READY')} />
      <ul class={CANDIDATE_GRID} data-inbox-section="ready">
        {rows.map(({ need, pick }) => (
          <ProductCard
            item={pick}
            viewOwner={viewOwner}
            canBuy={props.canBuy}
            primary
            attributes={{ 'data-ready': String(pick.id) }}
          >
            <NeedLink name={need.name} href={needUrl(need.id, viewOwner)} />
            {props.withSession && (
              <SessionLink need={need} viewOwner={viewOwner} />
            )}
            {pick.brand && <span>{pick.brand}</span>}
            <PriceAgainstBudget
              listedPrice={pick.listedPrice}
              regularPrice={pick.regularPrice}
              currency={pick.currency}
              budget={need.budget}
              class="text-xs text-base-content"
            />
            <BrandNote brandSizes={brandSizes} brand={pick.brand} />
          </ProductCard>
        ))}
      </ul>
    </section>
  );
}

/**
 * A need's session, by its title, linking its page: a row's badge on the
 * inbox's global sections. It sits under the need's link, two text-xs lines
 * whose 44 px areas would overlap on a phone (#1210), so a coarse pointer
 * puts 30 px between them (mt-7 over the column's gap-0.5).
 */
function SessionLink(props: { need: Need; viewOwner: number | undefined }) {
  const { need } = props;
  return (
    <a
      href={sessionUrl(need.sessionId, props.viewOwner)}
      class="link link-hover break-words self-start pointer-coarse:mt-7"
      data-session-link={String(need.sessionId)}
    >
      {need.sessionTitle}
    </a>
  );
}

/**
 * A card per open session that holds something (plan section 4.4), newest
 * activity first: the session is reviewed on its own page, so the inbox
 * says only where each stands. The "New from the agent" slot sits above
 * them. CARD_GRID: a column on a phone, as many as fit from lg, each card
 * its row's height.
 */
function Sessions(props: { model: InboxModel; returnTo: string }) {
  const { model } = props;
  const { sessions } = model.inbox;
  const own = model.inbox.own.length;
  // The first of the owner's own two sections.
  const ownId = model.inbox.own.some((item) => item.lookingFor)
    ? LOOKING_ID
    : OWN_ID;
  if (sessions.length === 0) return null;
  return (
    <section aria-labelledby="inbox-sessions" data-inbox-section="sessions">
      {/* On a phone the row keeps the jump's 44 px area clear of the first
          card, which paints over it (#1210). */}
      <div class="flex items-baseline justify-between gap-3 pointer-coarse:mb-3">
        <SectionHeading
          id="inbox-sessions"
          text={t('agent.round.CARD_LABEL')}
        />
        {/* The owner's own wishlist sits past the cards: one tap there
            rather than a scroll past every session on a phone. An in-page
            anchor, which htmx leaves unboosted. */}
        {own > 0 && (
          <a href={`#${ownId}`} class="link text-sm shrink-0" data-own-jump="">
            {t('agent.OWN_JUMP', { count: own })}
          </a>
        )}
      </div>
      {/* Filled out of band by the seen POST's answer, never in this HTML (doc section 9). */}
      {model.isOwner && (
        <div
          id={NEW_SLOT_ID}
          hx-post={INBOX_SEEN_PATH}
          hx-trigger="load"
          hx-swap="none"
        ></div>
      )}
      <ul class={`${CARD_GRID} gap-3`}>
        {sessions.map((entry) => (
          <SessionCard
            entry={entry}
            viewOwner={model.viewOwner}
            isOwner={model.isOwner}
            returnTo={props.returnTo}
          />
        ))}
      </ul>
    </section>
  );
}

/**
 * One session's card: its title (a link to its page), the agent, how far
 * its review has come ("3 of 12 needs decided, 15 outfits to look at"),
 * the latest round's one line, how many of the session's questions wait
 * for an answer (the owner's), and one move. Review leads to the session's page
 * while something there waits on the owner, or for anyone but the owner.
 * An open session with nothing left to decide (its needs chosen or set
 * aside, its outfits answered) offers Done instead: the one move the
 * machine takes, and the inbox is the only place an open session is
 * listed, so hiding it would leave it open with no way to close it. A
 * past session is here only while a need of it is open again
 * (inboxSessionsSql): Review, its Undo is on its page.
 */
function SessionCard(props: {
  entry: InboxSession;
  viewOwner: number | undefined;
  isOwner: boolean;
  returnTo: string;
}) {
  const { entry, viewOwner, isOwner } = props;
  const { session } = entry;
  const href = sessionUrl(session.id, viewOwner);
  const headingId = `session-${session.id}`;
  const offersDone =
    isOwner && session.state === 'open' && !sessionWaits(session.counts);
  const questions = entry.openQuestions;
  return (
    <Card
      as="li"
      variant="content"
      class="h-full"
      bodyClass="p-4 gap-2"
      aria-labelledby={headingId}
      data-session={String(session.id)}
    >
      <div class="flex items-start justify-between gap-3">
        {/* A block link: a title that wraps beside the badge is one box, not
            two line fragments with a gap between them that a tap at its
            centre falls through (#1210). */}
        <h3 id={headingId} class="font-semibold break-words min-w-0">
          <a href={href} class="link link-hover block">
            {session.title}
          </a>
        </h3>
        {questions > 0 && (
          <span
            class="badge badge-soft badge-primary badge-sm shrink-0"
            data-open-questions={String(questions)}
          >
            {questionsForYou(questions)}
          </span>
        )}
      </div>
      <FromAgent agent={session.agent} />
      <ReviewProgress
        decided={entry.needsDecided}
        total={entry.needs}
        outfitsWaiting={session.counts.outfitsWaiting}
        outfitsHref={undefined}
      />
      {session.latestRound?.summary && (
        <p
          class="text-sm text-muted line-clamp-2 break-words"
          data-session-summary=""
        >
          {session.latestRound.summary}
        </p>
      )}
      <div class="mt-auto pt-1">
        {offersDone ? (
          <SessionAction session={session} returnTo={props.returnTo} />
        ) : (
          <a
            href={href}
            class="btn btn-primary btn-sm"
            aria-label={t('agent.round.REVIEW_LABEL', { title: session.title })}
            data-session-review=""
          >
            {t('agent.REVIEW')}
          </a>
        )}
      </div>
    </Card>
  );
}

/**
 * "Looking for" (#1535): the owner's own items that are a kind of piece they
 * have not found yet, each with what they would pay (the budget is
 * `private`, so a VIEW grantee sees none). "Bought it" is on its card as on
 * any own item's: what is found may be recorded without a stop as a product.
 */
function LookingFor({ model }: { model: InboxModel }) {
  const items = model.inbox.own.filter((item) => item.lookingFor);
  if (items.length === 0) return null;
  return (
    <section aria-labelledby={LOOKING_ID}>
      <SectionHeading id={LOOKING_ID} text={t('mark.LOOKING_FOR')} />
      <ul class={CANDIDATE_GRID} data-inbox-section="looking-for">
        {items.map((item) => (
          <ProductCard
            item={item}
            viewOwner={model.viewOwner}
            canBuy={model.canEdit}
            primary={false}
            attributes={{ 'data-looking-for': String(item.id) }}
          >
            <AgentBadge agent={item.agent} byAgent={false} />
            {[item.brand, categoryLabel(item.category)]
              .filter(Boolean)
              .join(' · ')}
            {item.lookingForBudget && (
              <span class="text-base-content" data-looking-for-budget="">
                {t('wishlist.UP_TO', {
                  price: priceLabel(item.lookingForBudget),
                })}
              </span>
            )}
            {item.replaces && (
              <span>
                {t('wishlist.REPLACES', { name: itemName(item.replaces) })}
              </span>
            )}
          </ProductCard>
        ))}
      </ul>
    </section>
  );
}

function OwnWishlist({ model }: { model: InboxModel }) {
  const { brandSizes } = model.inbox;
  const own = model.inbox.own.filter((item) => !item.lookingFor);
  if (own.length === 0) return null;
  return (
    <section aria-labelledby={OWN_ID}>
      <SectionHeading id={OWN_ID} text={t('agent.OWN')} />
      <ul class={CANDIDATE_GRID} id="wishlist" data-inbox-section="own">
        {own.map((item) => (
          <ProductCard
            item={item}
            viewOwner={model.viewOwner}
            canBuy={model.canEdit}
            primary={false}
            attributes={{ 'data-own': String(item.id) }}
          >
            {item.suggested && <FromAgent agent={null} />}
            <AgentBadge agent={item.agent} byAgent={item.suggested} />
            {[item.brand, categoryLabel(item.category)]
              .filter(Boolean)
              .join(' · ')}
            <PriceAgainstBudget
              listedPrice={item.listedPrice}
              regularPrice={item.regularPrice}
              currency={item.currency}
              budget={null}
              class="text-xs text-base-content"
            />
            <BrandNote brandSizes={brandSizes} brand={item.brand} />
            {item.replaces && (
              <span>
                {t('wishlist.REPLACES', { name: itemName(item.replaces) })}
              </span>
            )}
          </ProductCard>
        ))}
      </ul>
    </section>
  );
}

/**
 * Rows collapsed under one count (doc section 4 D), each with what put it
 * there and Undo (the owner's): what was set aside (a need, or a pick of
 * an open need, with its reason), and, apart from it, what the agent
 * withdrew (#1358: "Withdrawn by <agent>", never the owner's feedback).
 * Picks a choice set aside come back with its own Undo, on the need's
 * screen; a withdrawn need's picks with the need's. `withSession`: each
 * need's row names its session (the inbox's global lists). A row offers
 * its own Undo only where the domain takes it: a need's per
 * needUndoIsOwners (one set aside or withdrawn while its session is past
 * comes back with that session's Undo), a pick's per pickUndoIsOwners.
 */
export function Collapsed(props: {
  rows: readonly SetAsideRow[];
  section: 'set-aside' | 'withdrawn' | 'session-set-aside';
  summary: (count: number) => string;
  isOwner: boolean;
  viewOwner: number | undefined;
  returnTo: string;
  withSession?: boolean;
}) {
  const { rows } = props;
  if (rows.length === 0) return null;
  return (
    <details
      class="collapse collapse-arrow bg-base-100 border border-base-300"
      data-inbox-section={props.section}
    >
      <summary class="collapse-title text-sm font-medium">
        {props.summary(rows.length)}
      </summary>
      <ul class="collapse-content flex flex-col divide-y divide-base-300">
        {rows.map((row) => (
          <SetAsideItem
            row={row}
            canUndo={
              props.isOwner &&
              (row.kind === 'pick'
                ? pickUndoIsOwners(row.need)
                : needUndoIsOwners(row.need))
            }
            viewOwner={props.viewOwner}
            returnTo={props.returnTo}
            withSession={props.withSession === true}
          />
        ))}
      </ul>
    </details>
  );
}

/**
 * The pieces found (#1535), under one count like what was set aside: off
 * the list of things to buy, but never out of reach, since the garment
 * bought for one may be the wrong one, or gone. The owner's way back is
 * Look for it again, which moves no outfit.
 */
function Found({ model, returnTo }: { model: InboxModel; returnTo: string }) {
  const { found } = model.inbox;
  if (found.length === 0) return null;
  return (
    <details
      class="collapse collapse-arrow bg-base-100 border border-base-300"
      data-inbox-section="found"
    >
      <summary class="collapse-title text-sm font-medium">
        {found.length === 1
          ? t('wishlist.FOUND_ONE')
          : t('wishlist.FOUND_COUNT', { count: found.length })}
      </summary>
      <ul class="collapse-content flex flex-col divide-y divide-base-300">
        {found.map((item) => (
          <li
            class="flex items-center gap-3 py-2"
            data-found-piece={String(item.id)}
          >
            <a
              href={garmentUrl(item.id, model.viewOwner)}
              class="link link-hover text-sm font-medium break-words min-w-0 flex-1"
            >
              {itemName(item)}
            </a>
            {model.isOwner && (
              <LookAgainForm
                pieceId={item.id}
                returnTo={returnTo}
                ariaLabel={`${t('wishlist.LOOK_AGAIN')}: ${itemName(item)}`}
              />
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}

function SetAsideItem(props: {
  row: SetAsideRow;
  canUndo: boolean;
  viewOwner: number | undefined;
  returnTo: string;
  withSession: boolean;
}) {
  const { row, viewOwner } = props;
  const need = row.need;
  const [href, name, detail, reason, undo] =
    row.kind === 'need'
      ? [
          needUrl(row.need.id, viewOwner),
          row.need.name,
          t('agent.SET_ASIDE_NEED'),
          setAsideText(row.need),
          needUrl(row.need.id, undefined, '/undo'),
        ]
      : [
          garmentUrl(row.pick.id, viewOwner),
          itemName(row.pick),
          row.need ? row.need.name : '',
          setAsideText(row.pick),
          garmentUrl(row.pick.id, undefined, '/undo'),
        ];
  return (
    <li
      class="flex items-center gap-3 py-2"
      data-set-aside={`${row.kind}:${row.kind === 'need' ? row.need.id : row.pick.id}`}
    >
      <div class="min-w-0 flex-1">
        <a href={href} class="link link-hover text-sm font-medium break-words">
          {name}
        </a>
        <p class="text-xs text-muted">
          {[detail, reason, props.withSession && need?.sessionTitle]
            .filter(Boolean)
            .join(' · ')}
        </p>
      </div>
      {props.canUndo && (
        <UndoForm
          action={undo}
          returnTo={props.returnTo}
          ariaLabel={`${t('agent.UNDO')}: ${name}`}
        />
      )}
    </li>
  );
}

/**
 * The seen POST's answer: the slot, out of band, naming the needs with
 * picks new since the owner last looked (each a link to its screen) under
 * their session's title (a link to its page), or empty when there are
 * none.
 */
export function NewFromAgent({ needs }: { needs: readonly NewNeed[] }) {
  const named = needs.slice(0, NEW_NAMED);
  const rest = needs.length - named.length;
  // The named needs by session, in the order their newest comes.
  const bySession = new Map<number, { title: string; needs: NewNeed[] }>();
  for (const need of named) {
    const entry = bySession.get(need.sessionId) ?? {
      title: need.sessionTitle,
      needs: [],
    };
    entry.needs.push(need);
    bySession.set(need.sessionId, entry);
  }
  return (
    <div id={NEW_SLOT_ID} hx-swap-oob="true">
      {needs.length > 0 && (
        <p
          class="alert alert-info alert-soft block py-2 text-sm mb-3"
          role="status"
          data-new-from-agent=""
        >
          <span class="font-medium">{t('agent.NEW')}</span>{' '}
          {[...bySession].map(([sessionId, entry], index) => (
            <>
              {index > 0 && '; '}
              <a
                href={sessionUrl(sessionId, undefined)}
                class="link font-medium"
              >
                {entry.title}
              </a>
              {': '}
              {entry.needs.map((need, at) => (
                <>
                  {at > 0 && ', '}
                  <a href={needUrl(need.id, undefined)} class="link">
                    {need.name}
                  </a>
                </>
              ))}
            </>
          ))}
          {rest > 0 && ` ${t('agent.NEW_MORE', { count: rest })}`}
        </p>
      )}
    </div>
  );
}
