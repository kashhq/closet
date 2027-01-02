import type { Child } from 'hono/jsx';
import type { Idea } from '../../wardrobe/generator';
import { DEFAULT_OCCASION, type Occasion } from '../../wardrobe/occasions';
import { AgentBadge } from '../agent-badge';
import { Card } from '../card';
import { PostForm } from '../form';
import type { IsoDate } from '../../calendar-date';
import { type CalendarEntry, entryPieces } from '../calendar/calendar-view';
import { dayLabel, occasionLabel } from '../date-labels';
import { ideaName, type IdeasWeather } from '../gallery/ideas';
import { adviceChips, ChipList } from '../gallery/chips';
// eslint-disable-next-line closet/no-foreign-page-import -- Today draws Ideas' Reasons chips; they move to a shared view piece (#718)
import { ideasEmpty, Reasons } from '../gallery/ideas-page';
import type { PoolGarment } from '../gallery/queries';
import { ideasUrl } from '../gallery/urls';
import { t, type Translated } from '../i18n';
import { agentName } from '../write-origin';
import type { OutfitDestination } from '../outfits/destination';
import { AwayLink } from '../trips/away-link';
import { PackLink } from '../trips/pack-link';
import { tripUrl } from '../trips/urls';
import { IDEA_GRID } from '../layout/columns';
import { PageShell } from '../layout/page-shell';
import { HangerIcon, SavedToast, StripFlags } from '../layout/parts';
import { sheetOpener } from '../layout/sheet';
import { collagePieces, OutfitCollage, outfitLabel } from '../outfits/collage';
import type { NeedsToDecide } from '../wishlist/inbox';
import { roundWaiting } from '../wishlist/round-text';
import type { WaitingSession, WaitingSessions } from '../wishlist/rounds';
import { sessionUrl, WISHLIST_PATH } from '../wardrobe/urls';
import { ADD_SHEET_ID, AddSheet } from '../wardrobe/wardrobe-header';
import { EntrySelfie } from '../selfies/views';
import { entryEditUrl } from '../calendar/urls';
import { WornControl } from '../wears/worn-control';
import { SnapStrip, SnapStripsInit, snapItem } from '../strip/snap-strip';
import type { ViewContext } from '../view-context';
import { UserWeatherLine } from '../weather/views';
import { PlanWeekForm } from '../week-plan/views';
import type { PendingProposals } from '../housekeeping/queries';
import { HOUSEKEEPING_PATH, proposalUrl } from '../housekeeping/urls';
import { AskAgent } from '../requests/ask-sheet';
import { TodayRequestsSection } from '../requests/today-card';
import type { FirstRun, IdeasRow, PlannedRow, TodayModel } from './today';
import {
  ARCHIVED_FLAG,
  DISMISSED_FLAG,
  PROFILE_FLAG,
  type ProposalDecided,
  TODAY_PATH,
  todayIdeasUrl,
  WEAR_THIS_PATH,
  WORE_FLAG,
} from './urls';
import { woreYesterday, YesterdayLine } from './yesterday-line';

/**
 * The entry a tap landed here from (WORE_FLAG), only when the page shows it
 * worn: a stale or edited flag says nothing.
 */
function shownWorn(
  model: TodayModel,
  wore: number | undefined,
): number | undefined {
  const shown =
    woreYesterday(model.yesterday, wore) !== undefined ||
    model.rows.some(
      (row) =>
        row.kind === 'planned' &&
        row.entries.some((entry) => entry.id === wore && entry.worn),
    );
  return shown ? wore : undefined;
}

/**
 * Today (#15; docs/plans/2026-09-26-redesign.md, "Today"): the day's date,
 * its weather line, the agent's one card while a styling session's round
 * or a need waits on the owner (#333, #337, #1359), then a row per occasion: a planned outfit with "Wore
 * it" and "Change", or three ideas to swipe with "Wear this" and Refresh. A
 * summary with one decision on it: every card leads into another tab's page
 * with the destination set, and Today stores nothing of its own.
 *
 * Network-first, not a stale-while-revalidate tab root (src/web/page-cache.ts):
 * all of it is the day's (the plan, the ideas, what was worn), so a copy
 * from yesterday would offer yesterday's decision. Offline, the worker's
 * last copy shows with its age, and every write is data-needs-network.
 * "Ask your agent" (#1286) sits under the agent's card: its requests still
 * to show, then the sheet's opener, which queues offline (the outbox).
 * Being the day's anyway, it renders the weather line itself, from the
 * read its ideas are matched with, where the stale-while-revalidate pages
 * load it after them (WeatherSlot): one request and one weather read
 * fewer on every open of the app (#158).
 *
 * Until the closet can be dressed as an outfit (`model.firstRun`, #666)
 * the page is the first-run path instead: a welcome and one primary
 * action, "Add your first garment", opening the add sheet (camera first);
 * the weather line (the city) once a garment is in; no plan controls and
 * no ideas until then, as they could plan nothing.
 */
export function TodayPage(props: {
  ctx: ViewContext;
  model: TodayModel;
  timeZone: string;
  now: Date;
  /** After "Wear this" (WORE_FLAG): the entry it wore. */
  wore?: number;
  /**
   * After a housekeeping proposal's decision (#1384): how many garments
   * its confirm archived (ARCHIVED_FLAG), how many profile changes it
   * wrote (PROFILE_FLAG, #1492), or that it was dismissed.
   */
  proposal?: ProposalDecided;
}) {
  const { ctx, model } = props;
  const firstRun = model.firstRun ?? null;
  const wore = shownWorn(model, props.wore);
  return (
    <PageShell
      ctx={ctx}
      name="today"
      title={t('today.TITLE')}
      bar={{ title: dayLabel(model.today) }}
      width="wide"
      body={{ gap: 4 }}
      offlineNote={t('today.OFFLINE')}
      swapsOnResume
      overlays={
        <>
          {firstRun && (
            <AddSheet
              tab="closet"
              viewOwner={undefined}
              canEdit
              newCapsule={false}
            />
          )}
          {wore !== undefined && (
            <SavedToast id="wore-toast" text={t('wear.status.WORN')} />
          )}
          {props.proposal && <ProposalToast decided={props.proposal} />}
          <StripFlags
            names={[WORE_FLAG, ARCHIVED_FLAG, PROFILE_FLAG, DISMISSED_FLAG]}
          />
        </>
      }
    >
      {firstRun && <FirstRunCard stage={firstRun} />}
      <WeatherRow model={model} timeZone={props.timeZone} now={props.now} />
      {model.away.map((trip) => (
        <AwayLink trip={trip} class="self-start" />
      ))}
      {/* Their own stack, with no gap: each line is already a control high.
          Empty, it draws no box, so adds no gap of the body's. */}
      <div class="flex flex-col empty:hidden">
        {model.toPack.map((trip) => (
          <PackLink trip={trip} today={model.today} />
        ))}
        <YesterdayLine yesterday={model.yesterday} wore={wore} />
      </div>
      {model.tripOutfits.length > 0 && (
        <TripOutfits outfits={model.tripOutfits} />
      )}
      <AgentBlock
        sessions={model.sessions}
        needs={model.needs}
        housekeeping={model.housekeeping}
        requests={model.requests}
      />
      {/* Not on the first-run path: its one primary is adding a garment. */}
      {!firstRun && (
        <AskAgent subject={null} label={t('today.TITLE')} class="self-start" />
      )}
      {model.rows.map((row) =>
        row.kind === 'planned' ? (
          <PlannedRowView row={row} today={model.today} wore={wore} />
        ) : (
          <IdeasRowView row={row} today={model.today} />
        ),
      )}
      <SnapStripsInit />
      {!firstRun && (
        <div class="flex flex-wrap items-center gap-2">
          <a
            href={`/calendar/plan?for=day:${model.today}`}
            class="btn btn-ghost btn-sm"
          >
            + {t('today.PLAN_ANOTHER')}
          </a>
          {/* The week ahead (#16): lands on the calendar with what it
                planned. From lg it is the one beside the weather. */}
          <PlanWeekForm small class="lg:hidden" />
        </div>
      )}
    </PageShell>
  );
}

/**
 * The outfits the trip packed for today, under its "Away" link: not on the
 * calendar until "Wore it" (the trip's own create-and-wear route, back
 * here), after which each is an ordinary planned card.
 */
function TripOutfits(props: { outfits: TodayModel['tripOutfits'] }) {
  return (
    <section class="flex flex-col gap-2" data-today-trip="">
      <h2 class="px-2 text-xs font-semibold uppercase tracking-wide text-muted">
        {t('today.TRIP_OUTFITS')}
      </h2>
      <div class={`flex flex-col gap-2 ${IDEA_GRID}`}>
        {props.outfits.map((outfit, index) => (
          <TripOutfitCard outfit={outfit} eager={index === 0} />
        ))}
      </div>
    </section>
  );
}

function TripOutfitCard(props: {
  outfit: TodayModel['tripOutfits'][number];
  eager: boolean;
}) {
  const { outfit } = props;
  const name = outfit.name || t('UNTITLED_OUTFIT');
  const pieces = collagePieces(outfit.garments, {
    warn: true,
    ownerView: true,
  });
  return (
    <Card
      as="article"
      variant="content"
      bodyClass="p-3 gap-3"
      data-trip-outfit={outfit.tripOutfitId}
    >
      <a
        href={`/outfits/${outfit.outfitId}`}
        aria-label={outfitLabel(name, pieces)}
      >
        <OutfitCollage garments={pieces} eager={props.eager} />
      </a>
      <div class="flex items-center gap-2">
        <h3 class="font-semibold text-sm line-clamp-2 flex-1">{name}</h3>
        <span class="text-xs text-muted">
          {occasionLabel(outfit.occasion ?? DEFAULT_OCCASION)}
        </span>
      </div>
      <div class="flex">
        <WornControl
          worn={false}
          createUrl={tripUrl(
            outfit.tripId,
            `/outfits/${outfit.tripOutfitId}/wear`,
          )}
          size="button"
          returnTo={TODAY_PATH}
        />
      </div>
    </Card>
  );
}

/**
 * The weather line (the city once a garment is in, on the first-run path)
 * and, from lg, "Plan my week" beside it. Below lg that button stays in the
 * foot's row, the phone's place for it: the server cannot know the width,
 * so it renders both and CSS shows one, rather than reordering the DOM
 * (a phone's focus order follows what it sees). `max-lg:contents`: below
 * lg the row draws no box, so the line is the body's own child as before
 * and no gap is added when it renders nothing.
 */
function WeatherRow(props: { model: TodayModel; timeZone: string; now: Date }) {
  const firstRun = props.model.firstRun ?? null;
  const weather = firstRun === 'empty' ? null : props.model.weather;
  if (!weather && firstRun) return null;
  return (
    <div class="max-lg:contents lg:flex lg:items-start lg:gap-4">
      {weather && (
        <UserWeatherLine
          weather={weather}
          timeZone={props.timeZone}
          now={props.now}
        />
      )}
      {!firstRun && (
        <PlanWeekForm small class="hidden lg:block lg:ml-auto lg:shrink-0" />
      )}
    </div>
  );
}

/**
 * The first-run path's card (#666): the welcome and "Add your first
 * garment" on an empty closet; once garments are in but no outfit's worth,
 * what is missing and "Add a garment". Its button opens the add sheet in
 * place (a dialog, no navigation), so the camera is one more tap.
 */
function FirstRunCard({ stage }: { stage: FirstRun }) {
  const empty = stage === 'empty';
  return (
    <Card
      as="section"
      variant="content"
      bodyClass="p-4 gap-3 items-center text-center"
      data-first-run={stage}
      aria-labelledby="first-run-title"
    >
      <HangerIcon class="size-12 text-muted" strokeWidth="1.5" />
      <h2 id="first-run-title" class="card-title">
        {t(
          empty
            ? 'today.firstRun.WELCOME_TITLE'
            : 'today.firstRun.INCOMPLETE_TITLE',
        )}
      </h2>
      <p class="text-sm text-muted">
        {t(empty ? 'today.firstRun.WELCOME' : 'today.firstRun.INCOMPLETE')}
      </p>
      <button
        type="button"
        class="btn btn-primary"
        {...sheetOpener(ADD_SHEET_ID)}
        data-first-run-add=""
      >
        {t(empty ? 'today.firstRun.ADD_FIRST' : 'today.firstRun.ADD_MORE')}
      </button>
    </Card>
  );
}

/** A housekeeping proposal's decision said on landing (#1384): the archive's count, as select mode's, or the profile changes written. */
function ProposalToast(props: { decided: ProposalDecided }) {
  return <SavedToast id="proposal-toast" text={proposalToast(props.decided)} />;
}

function proposalToast(decided: ProposalDecided): Translated {
  if (decided === 'dismissed') return t('housekeeping.DISMISSED_TOAST');
  if ('profile' in decided) {
    if (decided.profile === 0) return t('housekeeping.PROFILE_TOAST_NONE');
    return decided.profile === 1
      ? t('housekeeping.PROFILE_TOAST_ONE')
      : t('housekeeping.PROFILE_TOAST', { count: decided.profile });
  }
  return decided.archived === 1
    ? t('BULK_ARCHIVED_ONE')
    : t('BULK_ARCHIVED', { count: decided.archived });
}

/**
 * The agent's one block (#1397; docs/plans/2026-12-15-session-review.md
 * section 8): what waits on the owner from their agent, as rows a control high,
 * so the day's own rows start on the first phone screen (the height
 * budget, test/styling-sessions.spec.ts: three session rows and three
 * requests and a housekeeping row together). The sessions' rows, else the
 * needs' line (one agent part at most), then the housekeeping row
 * (#1384), then the requests' rows (TodayRequestsSection). Nothing when
 * none of them has a row. Its parts' headings are h2, as the day rows'
 * (RowHeading): the block sits straight under the page's h1, and an h3
 * there skips a level (the page audit's heading-order).
 */
function AgentBlock(
  props: Pick<TodayModel, 'sessions' | 'needs' | 'housekeeping' | 'requests'>,
) {
  const requests = props.requests?.shown.length ? props.requests : undefined;
  const parts = [
    agentPart(props),
    props.housekeeping && <HousekeepingLine pending={props.housekeeping} />,
    requests && <TodayRequestsSection requests={requests} />,
  ].filter(Boolean);
  if (parts.length === 0) return null;
  return (
    <Card variant="content" bodyClass="p-3 gap-3" data-today-agent="">
      {parts.map((part, index) => (
        <>
          {index > 0 && <hr class="border-base-300" />}
          {part}
        </>
      ))}
    </Card>
  );
}

/** The block's agent part: the waiting sessions' rows, else the needs' line, else none. */
function agentPart(props: Pick<TodayModel, 'sessions' | 'needs'>) {
  if (props.sessions) return <SessionRows sessions={props.sessions} />;
  if (props.needs) return <NeedsLine needs={props.needs} />;
  return null;
}

/**
 * The styling sessions with something waiting (#337, #1359's plan section
 * 7; sessionRoundsSql): a row each, its title over "3 outfits, 7 pieces to
 * consider" (no taller than its Review button), and Review to the
 * session's page (the review list, #1393); newest round first, at most
 * TODAY_SESSIONS, then "N more" to the inbox. Counted live, so a row
 * shrinks as the owner decides and goes at zero (nothing to dismiss).
 * Which agent, and what it said, are the session page's.
 */
function SessionRows({ sessions }: { sessions: WaitingSessions }) {
  const more = sessions.count - sessions.shown.length;
  return (
    <section
      class="flex flex-col gap-1"
      aria-labelledby="today-sessions-title"
      data-today-sessions={String(sessions.count)}
    >
      <h2
        id="today-sessions-title"
        class="text-xs font-semibold uppercase tracking-wide text-muted"
      >
        {t('agent.round.CARD_LABEL')}
      </h2>
      <ul class="flex flex-col divide-y divide-base-300">
        {sessions.shown.map((row) => (
          <SessionRow row={row} />
        ))}
      </ul>
      {more > 0 && (
        <a
          href={WISHLIST_PATH}
          class="link text-sm self-start"
          data-today-sessions-more=""
        >
          {more === 1
            ? t('agent.round.MORE_ONE')
            : t('agent.round.MORE', { count: more })}
        </a>
      )}
    </section>
  );
}

function SessionRow({ row }: { row: WaitingSession }) {
  return (
    <li
      class="flex items-center gap-3 py-1.5"
      data-agent-round={String(row.roundId)}
      data-today-session={String(row.sessionId)}
    >
      {/* Two short lines inside the Review button's 44 px row, each cut
          to its width, so the count is never the part cut off. */}
      <div class="flex-1 min-w-0 leading-tight">
        <p class="truncate text-sm font-medium">{row.title}</p>
        <p class="truncate text-xs text-muted">{roundWaiting(row)}</p>
      </div>
      <a
        href={sessionUrl(row.sessionId, undefined)}
        class="btn btn-primary btn-sm shrink-0"
        aria-label={t('agent.round.REVIEW_LABEL', { title: row.title })}
      >
        {t('agent.REVIEW')}
      </a>
    </li>
  );
}

/** Sentence-initial: no token's name means "Your agent", its own keys. */
function needsText({ agent, count }: NeedsToDecide): Translated {
  if (!agent) {
    return count === 1
      ? t('agent.TODAY_CARD_UNNAMED_ONE')
      : t('agent.TODAY_CARD_UNNAMED', { count });
  }
  return count === 1
    ? t('agent.TODAY_CARD_ONE', { agent: agentName(agent) })
    : t('agent.TODAY_CARD', { agent: agentName(agent), count });
}

/**
 * "Dana’s agent has 4 needs for you to decide on", with Review (the
 * Wishlist inbox, #333): the block's agent part while no round waits.
 * Gone by itself once no open need has an option left to choose.
 */
function NeedsLine({ needs }: { needs: NeedsToDecide }) {
  return (
    <ReviewLine
      text={needsText(needs)}
      href={WISHLIST_PATH}
      data-agent-needs={String(needs.count)}
    />
  );
}

/** A line of the agent's block: one sentence, and Review where it is decided. */
function ReviewLine(props: {
  text: Translated;
  href: string;
  'data-agent-needs'?: string;
  'data-today-housekeeping'?: string;
}) {
  const { text, href, ...data } = props;
  return (
    <div class="flex items-center gap-3" {...data}>
      <p class="text-sm flex-1 min-w-0 break-words">{text}</p>
      <a href={href} class="btn btn-primary btn-sm shrink-0">
        {t('agent.REVIEW')}
      </a>
    </div>
  );
}

/**
 * One pending proposal is its own sentence, per action ("Your agent
 * suggests archiving 3 garments"); more read neutrally, whatever their
 * actions, as the list holds them all.
 */
function housekeepingText({ count, newest }: PendingProposals): Translated {
  if (count > 1) return t('today.housekeeping.MANY', { count });
  const { garments, lines } = newest;
  switch (newest.action) {
    case 'archive':
      return garments === 1
        ? t('today.housekeeping.ARCHIVE_ONE')
        : t('today.housekeeping.ARCHIVE', { count: garments });
    case 'merge':
      return garments === 1
        ? t('today.housekeeping.MERGE_ONE')
        : t('today.housekeeping.MERGE', { count: garments });
    case 'bought':
      return garments === 1
        ? t('today.housekeeping.BOUGHT_ONE')
        : t('today.housekeeping.BOUGHT', { count: garments });
    case 'profile':
      return lines === 1
        ? t('today.housekeeping.PROFILE_ONE')
        : t('today.housekeeping.PROFILE', { count: lines });
  }
}

/**
 * The agent's pending housekeeping proposals (#1384, src/web/housekeeping/
 * AGENTS.md), with Review: the one proposal's page, or the list while
 * several wait. Counted live; an expired one has left (nothing to dismiss
 * here: the proposal's own Dismiss says no).
 */
function HousekeepingLine({ pending }: { pending: PendingProposals }) {
  return (
    <ReviewLine
      text={housekeepingText(pending)}
      href={
        pending.count === 1 ? proposalUrl(pending.newest.id) : HOUSEKEEPING_PATH
      }
      data-today-housekeeping={String(pending.count)}
    />
  );
}

/** An occasion's heading and its Refresh: at the row's far edge on a phone, beside the heading from lg, where the edge is a screen away. */
function RowHeading(props: { occasion: Occasion; children?: Child }) {
  return (
    <div class="flex items-center justify-between gap-2 px-2 lg:justify-start lg:gap-4">
      <h2 class="text-xs font-semibold uppercase tracking-wide text-muted">
        {occasionLabel(props.occasion)}
      </h2>
      {props.children}
    </div>
  );
}

function PlannedRowView(props: {
  row: PlannedRow;
  today: IsoDate;
  wore: number | undefined;
}) {
  const { row, today } = props;
  return (
    <section
      class="flex flex-col gap-2"
      data-today-row="planned"
      data-occasion={row.occasion}
    >
      <RowHeading occasion={row.occasion} />
      {/* The ideas' tracks from lg, so a planned card is an idea card's
            size; below lg the section's own stack. */}
      <div class={`flex flex-col gap-2 ${IDEA_GRID}`}>
        {row.entries.map((entry, index) => (
          <PlannedCard
            entry={entry}
            today={today}
            eager={index === 0}
            focused={entry.id === props.wore}
          />
        ))}
      </div>
    </section>
  );
}

function PlannedCard(props: {
  entry: CalendarEntry;
  today: IsoDate;
  eager: boolean;
  /** The entry "Wear this" just wore: its Undo takes focus. */
  focused: boolean;
}) {
  const { entry, today } = props;
  const name = entry.outfit.name || t('UNTITLED_OUTFIT');
  const pieces = entryPieces(entry, today);
  return (
    <Card
      as="article"
      variant="content"
      bodyClass="p-3 gap-3"
      data-entry={entry.id}
    >
      <a
        href={`/outfits/${entry.outfit.id}`}
        aria-label={outfitLabel(name, pieces)}
      >
        <OutfitCollage garments={pieces} eager={props.eager} />
      </a>
      <div class="flex items-center gap-2">
        <h3 class="font-semibold text-sm line-clamp-2 flex-1">{name}</h3>
        <AgentBadge agent={entry.agent} />
        {/* The mirror photo, or the camera to take it: taking one marks
              the entry worn (#19). */}
        <EntrySelfie
          entryId={entry.id}
          day={today}
          selfie={entry.selfie}
          canTake
          returnTo={TODAY_PATH}
          size="card"
        />
      </div>
      <div class="flex items-center gap-2">
        <WornControl
          entryId={entry.id}
          outfitId={entry.outfit.id}
          worn={entry.worn}
          label={name}
          size="button"
          returnTo={TODAY_PATH}
          autofocus={props.focused}
        />
        {/* The gallery for this entry's place: a pick changes its outfit
              rather than adding one (#69). Not once worn: a worn entry is
              that day's record. */}
        {!entry.worn && (
          <a
            href={ideasUrl({
              destination: {
                kind: 'day',
                day: today,
                occasion: entry.occasion,
                replace: entry.id,
              },
            })}
            class="btn btn-ghost btn-sm"
            data-change-entry={entry.id}
          >
            {t('today.CHANGE')}
          </a>
        )}
        {!entry.worn && (
          <a
            href={entryEditUrl(entry.id)}
            class="btn btn-ghost btn-sm"
            aria-label={t('moveEntry.TITLE')}
            data-move-entry={entry.id}
          >
            {t('moveEntry.ACTION')}
          </a>
        )}
      </div>
    </Card>
  );
}

/**
 * A row of today's ideas for an occasion: the whole answer of Refresh
 * (GET /today/ideas, swapped over this row), so the next page, its own
 * Refresh and the strip arrive together.
 */
export function IdeasRowView(props: { row: IdeasRow; today: IsoDate }) {
  const { row, today } = props;
  return (
    // Refresh is a btn-xs over the strip, which paints later: a phone's gap
    // leaves its 44 px area room (main.css, Touch hit areas; #1210).
    <section
      class="flex flex-col gap-2 pointer-coarse:gap-2.5"
      data-today-row="ideas"
      data-occasion={row.occasion}
      data-page={row.page}
    >
      <RowHeading occasion={row.occasion}>
        {row.ideas.length > 0 && (
          <button
            type="button"
            class="btn btn-ghost btn-xs"
            hx-get={todayIdeasUrl(
              row.occasion,
              row.nextPage,
              row.tripId !== undefined,
            )}
            hx-target="closest [data-today-row]"
            hx-swap="outerHTML"
            aria-label={t('today.REFRESH_LABEL')}
          >
            <span aria-hidden="true">⤮</span> {t('today.REFRESH')}
          </button>
        )}
      </RowHeading>
      {row.ideas.length > 0 && <ChipList chips={adviceChips(row.weather)} />}
      {row.ideas.length > 0 ? (
        <SnapStrip
          size="peek"
          label={t('today.STRIP_LABEL')}
          listbox={false}
          desktop="grid"
          tapThrough
          class="pb-2"
        >
          {row.ideas.map((idea, index) => (
            <IdeaCard
              idea={idea}
              occasion={row.occasion}
              weather={row.weather}
              eager={index === 0}
            />
          ))}
        </SnapStrip>
      ) : (
        <IdeasRowEmpty row={row} today={today} />
      )}
      {row.ideas.length > 0 && (
        // Its margin keeps its 44 px area clear of + Plan another below it
        // on a phone (#1210).
        <a
          href={ideasUrl({ destination: destinationOf(row, today) })}
          class="link link-hover text-sm px-2 self-start pointer-coarse:mb-2"
        >
          {t('today.MORE_IDEAS')}
        </a>
      )}
    </section>
  );
}

/** Where "More ideas" aims: the day, or on a trip its day there (the destination's weather). */
function destinationOf(row: IdeasRow, today: IsoDate): OutfitDestination {
  const { tripId, occasion } = row;
  return tripId === undefined
    ? { kind: 'day', day: today, occasion }
    : { kind: 'trip', tripId, day: today, occasion };
}

function IdeasRowEmpty({ row, today }: { row: IdeasRow; today: IsoDate }) {
  const { message, href, action } = ideasEmpty(row.emptyReason, {
    destination: destinationOf(row, today),
    inCapsule: false,
  });
  return (
    <p class="px-2 text-sm text-muted">
      {message}{' '}
      <a href={href} class="link">
        {action}
      </a>
    </p>
  );
}

function IdeaCard(props: {
  idea: Idea<PoolGarment>;
  occasion: Occasion;
  weather: IdeasWeather | null;
  eager: boolean;
}) {
  const { idea } = props;
  const ideaKey = idea.garments.map((g) => g.id).join(',');
  return (
    <Card
      as="article"
      variant="content"
      bodyClass="p-3 gap-3"
      {...snapItem({
        value: ideaKey,
        selected: props.eager,
        size: 'peek',
        listbox: false,
        desktop: 'grid',
      })}
      data-idea={ideaKey}
    >
      <OutfitCollage garments={idea.garments} eager={props.eager} />
      <h3 class="font-semibold text-sm line-clamp-2">
        {ideaName(idea.garments)}
      </h3>
      <Reasons idea={idea} weather={props.weather} />
      <PostForm action={WEAR_THIS_PATH} class="mt-auto">
        {idea.garments.map((g) => (
          <input type="hidden" name="garmentId" value={String(g.id)} />
        ))}
        <input type="hidden" name="occasion" value={props.occasion} />
        <button type="submit" class="btn btn-primary w-full">
          {t('today.WEAR_THIS')}
        </button>
      </PostForm>
    </Card>
  );
}
