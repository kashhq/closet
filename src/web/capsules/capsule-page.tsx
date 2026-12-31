import type { Spend } from '../../wardrobe/money';
import { AgentBadge } from '../agent-badge';
import { ideasUrl } from '../gallery/urls';
import { t } from '../i18n';
import { PageShell } from '../layout/page-shell';
import { EmptyState, SavedToast, StripFlags } from '../layout/parts';
import { stylingUrl } from '../styling/urls';
import type { ViewContext } from '../view-context';
import type { GridPage } from '../wardrobe/queries';
import { capsuleUrl, sessionUrl, wardrobeUrl } from '../wardrobe/urls';
import { dayLabeller, verdictText } from '../wishlist/session-parts';
import type { CapsuleSession } from '../wishlist/sessions';
import {
  EMPTY_SEARCH,
  GarmentGrid,
  GarmentTiles,
  Tile,
  // eslint-disable-next-line closet/no-foreign-page-import -- a capsule shows the wardrobe grid; GarmentGrid and GarmentTiles move to a shared view piece (#718)
} from '../wardrobe/wardrobe-page';
import { garmentCountLabel, priceLabel } from '../wardrobe/garment';
import type { CapsuleView, ToBuyMember } from './queries';

/** The to-buy tiles a page draws (#1454); the total still covers every one. */
export const TO_BUY_SHOWN = 48;

export interface CapsulePageModel {
  capsule: CapsuleView;
  /** What is still to spend on its members to buy; undefined for a VIEW grantee (no prices). */
  toSpend: Spend | undefined;
  /** The first page of its members in the closet (inCloset), newest first. */
  page: GridPage;
  count: number;
  /** The shared wardrobe it is in; undefined for the requester's own. */
  viewOwner: number | undefined;
  /** Choose garments (the picker): the owner and a MANAGE grantee. */
  canEdit: boolean;
  /** Edit, delete and Build an outfit (outfits are the owner's own): the owner only. */
  isOwner: boolean;
  /** One-shot flags: after a create, after the picker saved. */
  created: boolean;
  saved?: { added: number; removed: number };
  /** APP_TIMEZONE and the request's instant: a session's verdict day. */
  timeZone: string;
  now: Date;
}

/** The capsule page's one-shot flags (CapsulePageQuery). */
const CAPSULE_PAGE_FLAGS = ['created', 'added', 'removed'] as const;

/**
 * GET /capsules/:id: the capsule's garments as the wardrobe grid shows them
 * (the same tiles and keyset pages: the sentinel asks /wardrobe/tiles with
 * `capsule`), archived members left out; what the requester may do with
 * it; and where it leads: the grid filtered to it, the picker, and
 * Styling (#42) cycling only its garments.
 */
export function CapsulePage(props: {
  ctx: ViewContext;
  model: CapsulePageModel;
}) {
  const { ctx, model } = props;
  const { capsule, viewOwner } = model;
  const search = { ...EMPTY_SEARCH, capsule: String(capsule.id) };
  return (
    <PageShell
      ctx={ctx}
      name="capsule"
      width="wide"
      bar={{
        title: capsule.name,
        back: capsuleUrl(undefined, viewOwner),
        actions: model.isOwner && (
          <a
            href={capsuleUrl(capsule.id, viewOwner, '/edit')}
            class="btn btn-ghost btn-sm"
          >
            {t('EDIT_CAPSULE')}
          </a>
        ),
      }}
      overlays={
        <>
          {model.created && (
            <SavedToast
              id="capsule-created-toast"
              text={t('CAPSULE_CREATED')}
            />
          )}
          {model.saved && (
            <SavedToast
              id="capsule-saved-toast"
              text={t('CAPSULE_MEMBERS_SAVED', model.saved)}
            />
          )}
          <StripFlags names={CAPSULE_PAGE_FLAGS} />
        </>
      }
    >
      {capsule.notes && (
        <p class="text-sm whitespace-pre-line text-base-content/70 mb-2 px-2">
          {capsule.notes}
        </p>
      )}
      <p class="text-sm text-muted mb-4 px-2 flex items-center gap-2">
        {garmentCountLabel(model.count)}
        <AgentBadge agent={capsule.agent} />
      </p>
      <CapsuleActions model={model} />
      {model.page.tiles.length === 0 && capsule.toBuy.length === 0 ? (
        <EmptyState message={t('CAPSULE_EMPTY')}>
          {model.canEdit && (
            <a href={pickerUrl(model)} class="btn btn-primary btn-sm">
              {t('CHOOSE_GARMENTS')}
            </a>
          )}
        </EmptyState>
      ) : (
        <GarmentGrid id="capsule-grid">
          <GarmentTiles
            page={model.page}
            search={search}
            viewOwner={viewOwner}
            selecting={false}
            firstPage
          />
        </GarmentGrid>
      )}
      <ToBuy model={model} />
      <Sessions model={model} />
    </PageShell>
  );
}

/**
 * The capsule's members to buy (#1454): wishlist items the owner still
 * wants, apart from the closet's tiles, each linking to its page (where
 * "Bought it" makes it a closet member), with its listed price and the
 * total still to spend per currency, never summed across. No prices for a
 * VIEW grantee (#680). At most TO_BUY_SHOWN tiles.
 */
function ToBuy({ model }: { model: CapsulePageModel }) {
  const { toBuy } = model.capsule;
  if (toBuy.length === 0) return null;
  const shown = toBuy.slice(0, TO_BUY_SHOWN);
  return (
    <section id="capsule-to-buy" class="mt-8 px-2">
      <h2 class="text-base font-semibold">
        {t('CAPSULE_TO_BUY', { count: toBuy.length })}
      </h2>
      {model.toSpend && <SpendLine spend={model.toSpend} />}
      <GarmentGrid id="capsule-to-buy-grid">
        {shown.map((member, index) => (
          <div class="min-w-0" data-to-buy={String(member.id)}>
            <Tile
              tile={toBuyTile(member)}
              viewOwner={model.viewOwner}
              eager={index < 4 && model.page.tiles.length === 0}
            />
            {member.listedPrice && (
              <p class="text-xs text-muted" data-price="">
                {priceLabel(member.listedPrice, member.currency ?? undefined)}
              </p>
            )}
          </div>
        ))}
      </GarmentGrid>
      {toBuy.length > shown.length && (
        <p class="text-sm text-muted mt-3">
          {t('CAPSULE_TO_BUY_MORE', { count: toBuy.length - shown.length })}
        </p>
      )}
    </section>
  );
}

/** The styling sessions building it (#1386), each with where it stands. */
function Sessions({ model }: { model: CapsulePageModel }) {
  const { sessions } = model.capsule;
  if (sessions.length === 0) return null;
  const dayOf = dayLabeller(model.timeZone, model.now);
  return (
    <section id="capsule-sessions" class="mt-8 px-2">
      <h2 class="text-base font-semibold mb-2">{t('CAPSULE_SESSIONS')}</h2>
      <ul class="flex flex-col gap-2">
        {sessions.map((session) => (
          <li data-capsule-session={String(session.id)}>
            {/* The whole row is the link: a title's own line is too small a target. */}
            <a
              href={sessionUrl(session.id, model.viewOwner)}
              class="flex flex-col justify-center min-h-11 group"
            >
              <span class="text-sm break-words group-hover:underline">
                {session.title}
              </span>
              <span class="text-xs text-muted">{standing(session, dayOf)}</span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Where a session stands: its needs still open, or a past one's verdict. */
function standing(
  { state, decidedAt, needsOpen }: CapsuleSession,
  dayOf: (instant: string) => string,
) {
  // A past session always has its instant (styling_session_decided_at_check).
  if (state !== 'open') return verdictText(state, dayOf(decidedAt!));
  return needsOpen === 1
    ? t('CAPSULE_SESSION_NEEDS_OPEN_ONE')
    : t('CAPSULE_SESSION_NEEDS_OPEN', { count: needsOpen });
}

function SpendLine({ spend }: { spend: Spend }) {
  const totals = spend.totals
    .map(({ amount, currency }) => priceLabel(amount, currency))
    .join(' · ');
  return (
    <p class="text-sm text-muted mb-3" data-to-spend="">
      {totals && t('CAPSULE_TO_SPEND', { totals })}
      {totals && spend.unpriced > 0 && ' · '}
      {spend.unpriced === 1
        ? t('CAPSULE_UNPRICED_ONE')
        : spend.unpriced > 1 &&
          t('CAPSULE_UNPRICED', { count: spend.unpriced })}
    </p>
  );
}

/** A member to buy as the grid's tile (its "To buy" or "Looking for" mark from the status and lookingFor). */
function toBuyTile(member: ToBuyMember) {
  return {
    id: member.id,
    name: member.name,
    category: member.category,
    status: 'wishlist' as const,
    photo: member.photo,
    quantity: member.quantity,
    condition: member.condition,
    lookingFor: member.lookingFor,
  };
}

function pickerUrl({ capsule, viewOwner }: CapsulePageModel): string {
  return wardrobeUrl(viewOwner, { pick: capsule.id });
}

/**
 * Where the capsule leads, for whoever may go there: the picker (owner and
 * MANAGE), the grid filtered to it, and the outfit builder (the owner's
 * own outfits only).
 */
function CapsuleActions({ model }: { model: CapsulePageModel }) {
  const { capsule, viewOwner } = model;
  // Include picks (#1458) is the owner's alone: Styling offers none over a share.
  const withPicks = model.isOwner && capsule.toBuy.length > 0;
  return (
    <div class="chip-row mb-6 px-2">
      {model.canEdit && (
        <a href={pickerUrl(model)} class="btn btn-primary btn-sm">
          {t('CHOOSE_GARMENTS')}
        </a>
      )}
      {model.count > 0 && (
        <a
          href={wardrobeUrl(viewOwner, { capsule: capsule.id })}
          class="btn btn-outline btn-sm"
        >
          {t('FILTER_WARDROBE_BY_CAPSULE')}
        </a>
      )}
      {/* Styling from the capsule (#42): every row cycles its garments.
          A grantee styles the shared wardrobe too, browsing only. */}
      {(model.count > 0 || withPicks) && (
        <a
          href={stylingUrl({
            capsuleId: capsule.id,
            ownerId: viewOwner,
            picks: withPicks,
          })}
          class="btn btn-outline btn-sm"
        >
          {t('BUILD_OUTFIT_FROM_CAPSULE')}
        </a>
      )}
      {/* The gallery's Ideas drawn from this capsule alone (#9; its pool
          filters through inCapsule). The owner's: outfits are private. */}
      {model.isOwner && model.count > 0 && (
        <a
          href={ideasUrl({
            destination: { kind: 'none' },
            capsuleId: capsule.id,
          })}
          class="btn btn-outline btn-sm"
        >
          {t('gallery.SWIPE_OUTFITS')}
        </a>
      )}
    </div>
  );
}
