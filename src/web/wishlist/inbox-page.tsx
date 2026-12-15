import { Card } from '../card';
import type { Child } from 'hono/jsx';
import type { OutfitCount } from '../../wardrobe/goes-with';
import { needUndoIsOwners, pickUndoIsOwners } from '../../wardrobe/suggestions';
import { unlocksText } from '../gallery/goes-with';
import { AgentBadge } from '../agent-badge';
import { t } from '../i18n';
import { PageSentinel } from '../page-sentinel';
import { CANDIDATE_GRID, OPTION_ROW, PAIR_GRID } from '../layout/columns';
import { PageShell } from '../layout/page-shell';
import { AskAgent } from '../requests/ask-sheet';
import { EmptyState } from '../layout/parts';
import { PostForm } from '../form';
import { BoughtItLink } from './bought-it';
import type { BrandSizeLookup } from '../sizes/queries';
import { BrandSizeNote } from '../sizes/views';
import type { ViewContext } from '../view-context';
import { categoryLabel } from '../wardrobe/garment';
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
  WardrobeAddSheet,
  wardrobeBar,
  type WardrobeHeaderProps,
} from '../wardrobe/wardrobe-header';
import {
  GROUPS_PAGE_SIZE,
  type Inbox,
  type InboxGroup,
  type InboxSession,
  type Need,
  type NewNeed,
  type AgentPick,
  SESSION_TOP_NEEDS,
  type SetAsideRow,
  sharedUnlocks,
} from './inbox';
import {
  SessionAction,
  SessionAsk,
  SessionFacts,
  SessionQuestions,
} from './session-parts';
import {
  type DecisionToastState,
  DecisionToastView,
  FromAgent,
  NeedFacts,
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
 * docs/plans/2026-10-05-muse-suggestions.md, section 4 D; grouped by styling
 * session since #1359, docs/plans/2026-11-30-styling-sessions.md, section
 * 6.1), top to bottom: Ready to buy (chosen, not bought; global, each
 * badged with its session), a section per session (readInbox's
 * `bySession`: its facts, summary and questions, its top SESSION_TOP_NEEDS
 * need cards, what the agent is still looking for, its one move), the
 * owner's own wishlist, the set-aside list and what the agent withdrew
 * (#1358; global, badged), and Past sessions. One primary per card: Bought
 * it, the need's "Compare and choose", or a session's Done. One markup: a
 * phone's single column; from `lg` two sessions side by side (PAIR_GRID, so
 * two can be compared) and four product cards across. "New from the agent"
 * is never in this HTML (doc section 9): the owner's page asks for it as it
 * loads (INBOX_SEEN_PATH) and the answer fills its slot out of band. A tab
 * root (stale-while-revalidate): nothing here names the day.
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
          class="link link-hover text-sm text-muted self-start py-2"
          data-past-sessions={String(inbox.pastSessions)}
        >
          {t('agent.session.PAST_LINK', { count: inbox.pastSessions })}
        </a>
      )}
    </PageShell>
  );
}

/**
 * The empty wishlist's way to its first item: by hand, or from a product
 * link. Once it has items, the header's add sheet adds more.
 */
function AddButtons({ viewOwner }: { viewOwner: number | undefined }) {
  return (
    <div class="flex gap-2">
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
        <ProductPhoto photo={item.photo} alt="" />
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
              price={pick.price}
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

/** A need's session, by its title, linking its page: a row's badge on the inbox's global sections. */
function SessionLink(props: { need: Need; viewOwner: number | undefined }) {
  const { need } = props;
  return (
    <a
      href={sessionUrl(need.sessionId, props.viewOwner)}
      class="link link-hover break-words self-start"
      data-session-link={String(need.sessionId)}
    >
      {need.sessionTitle}
    </a>
  );
}

/**
 * A section per session (plan section 6.1), newest activity first; from
 * `lg` two to a row, so sessions are compared side by side. The "New from
 * the agent" slot sits above them.
 */
function Sessions(props: { model: InboxModel; returnTo: string }) {
  const { model } = props;
  const { sessions } = model.inbox;
  if (sessions.length === 0) return null;
  return (
    <div class="flex flex-col" data-inbox-section="sessions">
      {/* Filled out of band by the seen POST's answer, never in this HTML (doc section 9). */}
      {model.isOwner && (
        <div
          id={NEW_SLOT_ID}
          hx-post={INBOX_SEEN_PATH}
          hx-trigger="load"
          hx-swap="none"
        ></div>
      )}
      <div class={PAIR_GRID}>
        {sessions.map((entry) => (
          <SessionSection
            entry={entry}
            viewOwner={model.viewOwner}
            isOwner={model.isOwner}
            returnTo={props.returnTo}
          />
        ))}
      </div>
    </div>
  );
}

/**
 * One session's section: its title (a link to its page), the agent, what
 * it holds, the latest round's summary and questions, its top need cards
 * and "All N needs" past them, what the agent is still looking for, and
 * its one move (the owner's). A past session is here only while a need of
 * it is open again (inboxSessionsSql); its Undo is on its page.
 */
function SessionSection(props: {
  entry: InboxSession;
  viewOwner: number | undefined;
  isOwner: boolean;
  returnTo: string;
}) {
  const { entry, viewOwner } = props;
  const { session, groups } = entry;
  const href = sessionUrl(session.id, viewOwner);
  const headingId = `session-${session.id}`;
  return (
    <section
      class="flex flex-col gap-3 min-w-0"
      aria-labelledby={headingId}
      data-session={String(session.id)}
    >
      <header class="flex flex-col gap-1.5">
        <div class="flex items-start justify-between gap-3">
          <h2 id={headingId} class="text-lg font-semibold break-words min-w-0">
            <a href={href} class="link link-hover">
              {session.title}
            </a>
          </h2>
          {props.isOwner && session.state === 'open' && (
            <SessionAction session={session} returnTo={props.returnTo} />
          )}
        </div>
        <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
          <FromAgent agent={session.agent} />
          <SessionFacts session={session} linkOutfits={props.isOwner} />
        </div>
        {session.latestRound?.summary && (
          <p class="text-sm break-words" data-session-summary="">
            {session.latestRound.summary}
          </p>
        )}
        <SessionQuestions questions={session.latestRound?.questions} />
        {props.isOwner && <SessionAsk session={session} />}
      </header>
      {groups.length > 0 && (
        <ul class="flex flex-col gap-4" data-session-needs="">
          {groups.slice(0, SESSION_TOP_NEEDS).map((group) => (
            <GroupCard group={group} viewOwner={viewOwner} />
          ))}
        </ul>
      )}
      {groups.length > SESSION_TOP_NEEDS && (
        <a
          href={href}
          class="link link-hover text-sm self-start py-2"
          data-session-all={String(groups.length)}
        >
          {t('agent.session.ALL_NEEDS', { count: groups.length })}
        </a>
      )}
      <StillLooking
        needs={entry.stillLooking}
        isOwner={props.isOwner}
        returnTo={props.returnTo}
      />
    </section>
  );
}

/**
 * One page of need cards and, when there are more, the sentinel that
 * fetches the next as it comes into view (the Ideas page's pattern): a
 * session's page (GET .../sessions/:id/more answers with this alone).
 */
export function GroupCards(props: {
  groups: readonly InboxGroup[];
  page: number;
  viewOwner: number | undefined;
  /** The next page's address. */
  moreHref: (page: number) => string;
}) {
  const { page, viewOwner } = props;
  const start = (page - 1) * GROUPS_PAGE_SIZE;
  const shown = props.groups.slice(start, start + GROUPS_PAGE_SIZE);
  const more = props.groups.length > start + GROUPS_PAGE_SIZE;
  return (
    <>
      {shown.map((group) => (
        <GroupCard group={group} viewOwner={viewOwner} />
      ))}
      {more && (
        <PageSentinel
          as="li"
          class="flex justify-center py-4 lg:col-span-2"
          href={props.moreHref(page + 1)}
          trigger="intersect once"
          marker="inbox"
        />
      )}
    </>
  );
}

/**
 * A need: its name, budget and how many options, then each option's
 * photo (the link named for a screen reader: the card's title is the need) with
 * its price and, when the options differ, "Unlocks N". The card is one link to the
 * decision screen (stretched over it, its one primary); a thumb opens the
 * screen with that option centred.
 */
function GroupCard(props: {
  group: InboxGroup;
  viewOwner: number | undefined;
}) {
  const { group, viewOwner } = props;
  const { need, options } = group;
  // The same count on every option decides nothing: said once, above them.
  const shared = sharedUnlocks(options, group.unlocks);
  return (
    <Card
      as="li"
      variant="content"
      class="relative"
      bodyClass="p-4 gap-3"
      data-need={String(need.id)}
    >
      <div class="min-w-0">
        <h3 class="font-semibold break-words">{need.name}</h3>
        <NeedFacts
          budget={need.budget}
          options={options.length}
          unlocks={shared}
        />
      </div>
      <ul class={OPTION_ROW}>
        {options.map((pick) => (
          <li>
            <a
              href={needUrl(need.id, viewOwner, '', { option: pick.id })}
              class="relative z-10 flex flex-col gap-1 no-underline"
              aria-label={itemName(pick)}
              data-option={String(pick.id)}
            >
              <ProductPhoto photo={pick.photo} alt="" />
              <PriceAgainstBudget
                price={pick.price}
                budget={need.budget}
                class="text-xs"
                compact
              />
              {!shared && <Unlocks count={group.unlocks?.get(pick.id)} />}
            </a>
          </li>
        ))}
      </ul>
      {/* `static`: the theme's touch hit area makes a btn-sm its own
            containing block (views/assets/main.css), which would shrink the
            stretched ::after to the button. */}
      <a
        href={needUrl(need.id, viewOwner)}
        class="btn btn-primary btn-sm static self-start after:absolute after:inset-0"
      >
        {t('agent.DECIDE')}
      </a>
      {/* A need is its owner's to ask about (#1286): above the stretched
            link, like the thumbs. */}
      {viewOwner === undefined && (
        <AskAgent
          subject={{ kind: 'need', id: need.id }}
          label={need.name}
          class="relative z-10"
        />
      )}
    </Card>
  );
}

/** "Unlocks 23 outfits": the owner's closet decides between options; nothing for a grantee. */
export function Unlocks({ count }: { count: OutfitCount | undefined }) {
  if (!count) return null;
  return (
    <span
      class="text-xs text-muted"
      data-unlocks={`${count.outfits}${count.capped ? '+' : ''}`}
    >
      {unlocksText(count)}
    </span>
  );
}

function OwnWishlist({ model }: { model: InboxModel }) {
  const { own, brandSizes } = model.inbox;
  if (own.length === 0) return null;
  return (
    <section aria-labelledby="inbox-own">
      <SectionHeading id="inbox-own" text={t('agent.OWN')} />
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
              price={item.price}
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
 * Needs the agent has no option for yet (owner decision on #333): one
 * compact line in their session's section, each with a one-tap "not now"
 * (Not for me on the need, reason not_now).
 */
export function StillLooking(props: {
  needs: readonly Need[];
  isOwner: boolean;
  returnTo: string;
}) {
  const { needs } = props;
  if (needs.length === 0) return null;
  return (
    <section class="flex flex-col gap-2" data-inbox-section="still-looking">
      <p class="text-sm text-muted px-1">{t('agent.STILL_LOOKING')}</p>
      <ul class="flex flex-wrap gap-2">
        {needs.map((need) => (
          <li
            class="badge badge-outline h-auto gap-1 py-1 pl-3 pr-1"
            data-looking={String(need.id)}
          >
            <span>{need.name}</span>
            {props.isOwner && (
              <PostForm action={needUrl(need.id, undefined, '/dismiss')}>
                <input type="hidden" name="returnTo" value={props.returnTo} />
                <button
                  type="submit"
                  name="reason"
                  value="not_now"
                  class="btn btn-ghost btn-xs btn-circle"
                  aria-label={t('agent.NOT_NOW_NEED', { need: need.name })}
                >
                  ×
                </button>
              </PostForm>
            )}
          </li>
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
