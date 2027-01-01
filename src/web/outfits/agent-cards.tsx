import { garmentMarks } from '../../wardrobe/marks';
import {
  isNoSignal,
  needsHeldTwice,
  OUTFIT_DISMISS_REASONS,
} from '../../wardrobe/suggestions';
import { PostForm } from '../form';
import { imageUrl } from '../files/image-url';
import { enlargeLabel, PhotoSet, viewerTrigger } from '../files/photo-viewer';
import { joinCopy, t, type Translated } from '../i18n';
import { suggestingAgentName } from '../write-origin';
import { AGENT_GRID, AGENT_PIECES } from '../layout/columns';
import { GarmentMark, markLabel } from '../layout/garment-mark';
import { GarmentSilhouette } from '../layout/parts';
import { stylingUrl } from '../styling/urls';
import { categoryLabel, priceLabel } from '../wardrobe/garment';
import { garmentUrl, needUrl, sessionUrl } from '../wardrobe/urls';
import { NotForMe, reasonText, UndoForm } from '../wishlist/suggestion-parts';
import { DECLINE_NOTE_MAX } from './schemas';
import {
  type AgentOutfit,
  type AgentPiece,
  type AgentSessionLine,
  standingOf,
} from './proposals';
import { isPieceToBuy } from './references';
import { outfitUrl, SESSION_OUTFITS_ID, sessionOutfitsUrl } from './urls';

/**
 * The agent's outfits as their owner reviews them (#335; on their styling
 * session's page since #1395, docs/plans/2026-12-15-session-review.md
 * section 5): those waiting on the owner as large cards, every piece big (a
 * tap opens the photo viewer), pieces to buy badged with their price and
 * named under the note; then those sent back and those needing a
 * replacement (a piece gone), the agent's to fix, apart and out of every
 * count; then those set aside,
 * collapsed, each with Undo. One markup: a card per row on a phone, two
 * from `lg` (AGENT_GRID). The Outfits tab shows a line per session
 * (AgentSessionLines) so the owner's own outfits lead it.
 */
export function SessionOutfits(props: {
  outfits: readonly AgentOutfit[];
  /** The page the moves come back to: the session's own. */
  returnTo: string;
}) {
  const { outfits, returnTo } = props;
  if (outfits.length === 0) return null;
  const waiting = outfits.filter((item) => standingOf(item) === 'waiting');
  const sentBack = outfits.filter((item) => standingOf(item) === 'sent-back');
  const toReplace = outfits.filter((item) => standingOf(item) === 'replace');
  const setAside = outfits.filter((item) => standingOf(item) === 'set-aside');
  return (
    <section
      id={SESSION_OUTFITS_ID}
      class="flex flex-col gap-3"
      aria-labelledby="session-outfits-title"
      data-agent-outfits=""
    >
      <h2 id="session-outfits-title" class="font-semibold">
        {t('outfits.agent.HEADING')}
      </h2>
      {waiting.length > 0 && (
        <ul class={AGENT_GRID}>
          {waiting.map((item, index) => (
            <AgentCard item={item} eager={index < 2} returnTo={returnTo} />
          ))}
        </ul>
      )}
      {sentBack.length > 0 && (
        <section
          class="flex flex-col gap-2 pt-2"
          aria-labelledby="session-sent-back-title"
          data-agent-sent-back=""
        >
          <h3 id="session-sent-back-title" class="font-semibold">
            {t('outfits.agent.SENT_BACK_HEADING')}
          </h3>
          <ul class={AGENT_GRID}>
            {sentBack.map((item) => (
              <AgentCard item={item} eager={false} returnTo={returnTo} />
            ))}
          </ul>
        </section>
      )}
      {toReplace.length > 0 && (
        <section
          class="flex flex-col gap-2 pt-2"
          aria-labelledby="session-replace-title"
          data-agent-replace=""
        >
          <h3 id="session-replace-title" class="font-semibold">
            {t('outfits.agent.REPLACE_HEADING')}
          </h3>
          <p class="text-sm text-muted">{t('outfits.agent.REPLACE_HINT')}</p>
          <ul class={AGENT_GRID}>
            {toReplace.map((item) => (
              <AgentCard item={item} eager={false} returnTo={returnTo} />
            ))}
          </ul>
        </section>
      )}
      {setAside.length > 0 && (
        <SetAside outfits={setAside} returnTo={returnTo} />
      )}
    </section>
  );
}

/**
 * The Outfits tab's "From <agent>" (#1395): one line per styling session
 * with the agent's outfits pending ("Winter office layers: 15 outfits to
 * look at"), each a link to the session's outfits, where they are decided.
 * Static: a line changes only when an outfit does, so bare /outfits stays
 * byte-stable.
 */
export function AgentSessionLines(props: {
  lines: readonly AgentSessionLine[];
}) {
  if (props.lines.length === 0) return null;
  return (
    <section
      class="flex flex-col gap-1 px-1"
      aria-labelledby="agent-sessions-title"
      data-agent-sessions=""
    >
      <h2 id="agent-sessions-title" class="font-semibold">
        {t('outfits.agent.TITLE', {
          agent: suggestingAgentName(
            props.lines.find((line) => line.agent)?.agent ?? null,
          ),
        })}
      </h2>
      <ul class="flex flex-col">
        {props.lines.map((line) => (
          <li>
            <a
              href={sessionOutfitsUrl(line.id)}
              class="link flex min-h-11 items-center text-sm break-words"
              data-agent-session={String(line.id)}
            >
              {t('outfits.agent.SESSION_LINE', {
                title: line.title,
                what: lineWhat(line),
              })}
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** "15 outfits to look at", "2 need a replacement", or both. */
function lineWhat(line: AgentSessionLine): Translated {
  const parts: Translated[] = [];
  if (line.waiting > 0) {
    parts.push(
      line.waiting === 1
        ? t('agent.review.OUTFITS_ONE')
        : t('agent.review.OUTFITS', { count: line.waiting }),
    );
  }
  if (line.sentBack > 0) {
    parts.push(
      line.sentBack === 1
        ? t('outfits.agent.LINE_SENT_BACK_ONE')
        : t('outfits.agent.LINE_SENT_BACK', { count: line.sentBack }),
    );
  }
  if (line.toReplace > 0) {
    parts.push(
      line.toReplace === 1
        ? t('outfits.agent.LINE_REPLACE_ONE')
        : t('outfits.agent.LINE_REPLACE', { count: line.toReplace }),
    );
  }
  return joinCopy(parts, ', ');
}

/** The card's moves after its primary: a row of ghost buttons. */
const SECONDARY = 'btn btn-ghost btn-sm';

/** What the card leads with, by where the outfit stands (one primary). */
type Primary =
  | { kind: 'save' | typeof LOVE_AND_CHOOSE | 'alternatives' }
  | { kind: 'choose'; piece: AgentPiece }
  /** Loved, and every piece missing is still looked for with nothing to choose. */
  | { kind: 'waiting' }
  | { kind: 'replace'; piece: AgentPiece };

const LOVE_AND_CHOOSE = 'love-and-choose';

function primaryOf(item: AgentOutfit): Primary {
  const gone = item.pieces.find((p) => p.setAside);
  if (gone && item.reaction !== 'declined') {
    return { kind: 'replace', piece: gone };
  }
  const toBuy = item.pieces.filter(isPieceToBuy);
  if (toBuy.length === 0) return { kind: 'save' };
  if (item.reaction === 'loved') {
    const piece = toBuy.find(
      ({ lookingFor, optionsNeedId }) => !lookingFor || optionsNeedId !== null,
    );
    return piece ? { kind: 'choose', piece } : { kind: 'waiting' };
  }
  // Two options of one need: Love and choose refuses it (choosePieces,
  // #1411), so the card leads to Styling to keep one.
  return needsHeldTwice(toBuy).length > 0
    ? { kind: 'alternatives' }
    : { kind: LOVE_AND_CHOOSE };
}

/** One outfit of the agent's; `returnTo`: where its moves come back to. */
function AgentCard(props: {
  item: AgentOutfit;
  eager: boolean;
  returnTo: string;
}) {
  const { item, returnTo } = props;
  const viewerSet = `agent-outfit-${item.id}-photos`;
  const primary = primaryOf(item);
  const name = item.name || t('UNTITLED_OUTFIT');
  const toBuy = item.pieces.filter(
    (piece) => isPieceToBuy(piece) && !piece.setAside,
  );
  return (
    <li
      id={`agent-outfit-${item.id}`}
      data-agent-outfit={String(item.id)}
      data-reaction={item.reaction}
      class="flex flex-col gap-3 rounded-box border border-base-300 bg-base-100 p-4 lg:p-3"
    >
      <div class="flex flex-col gap-1">
        <div class="flex items-start justify-between gap-2">
          <h3 class="font-medium leading-snug break-words min-w-0">
            <a href={outfitUrl(item.id)} class="link link-hover">
              {name}
            </a>
          </h3>
          {item.reaction === 'loved' && (
            <span class="badge badge-sm badge-soft badge-primary shrink-0">
              {t('outfits.agent.LOVED')}
            </span>
          )}
        </div>
        {item.note && (
          <p class="text-sm text-muted break-words" data-agent-note="">
            {item.note}
          </p>
        )}
        {item.reaction !== 'declined' && item.ownerNote && (
          <p class="text-sm break-words" data-owner-note="">
            {t('outfits.agent.YOU_ASKED', { note: item.ownerNote })}
          </p>
        )}
        {primary.kind === 'replace' && (
          <p class="text-sm text-warning" data-needs-replacement="">
            {t('outfits.agent.NEEDS_REPLACEMENT', {
              name: pieceName(primary.piece),
            })}
          </p>
        )}
        {primary.kind === 'alternatives' && (
          <p class="text-sm text-warning" data-agent-alternatives="">
            {t('outfits.agent.ALTERNATIVES')}
          </p>
        )}
        {primary.kind !== 'replace' && toBuy.length > 0 && (
          <p class="text-sm break-words" data-to-buy="">
            {t('outfits.agent.TO_BUY_LINE', {
              pieces: toBuy.map(toBuyText).join(', '),
            })}
          </p>
        )}
      </div>
      <PhotoSet
        id={viewerSet}
        photos={item.pieces.flatMap((piece) =>
          piece.photo ? [{ photo: piece.photo, alt: pieceName(piece) }] : [],
        )}
      />
      <ul class={AGENT_PIECES}>
        {item.pieces.map((piece) => (
          <PieceTile piece={piece} viewerSet={viewerSet} eager={props.eager} />
        ))}
      </ul>
      <div class="mt-auto flex flex-col gap-2 border-t border-base-300 pt-3">
        <PrimaryAction item={item} primary={primary} returnTo={returnTo} />
        <SecondaryActions item={item} primary={primary} returnTo={returnTo} />
      </div>
    </li>
  );
}

/**
 * After the primary: Just love it (beside Love and choose), Change this
 * (where the machine's `change` edge takes it: proposed or loved), Edit in
 * Styling, and Not for me. One needing a replacement offers only Not for
 * me here, one holding alternatives no Edit: either's primary is the edit.
 */
function SecondaryActions(props: {
  item: AgentOutfit;
  primary: Primary;
  returnTo: string;
}) {
  const { item, primary, returnTo } = props;
  const open = primary.kind !== 'replace';
  // Its primary is the edit already.
  const edit = open && primary.kind !== 'alternatives';
  return (
    <div class="flex flex-wrap items-start gap-1">
      {primary.kind === LOVE_AND_CHOOSE && (
        <PostForm action={`${outfitUrl(item.id)}/love`}>
          <input type="hidden" name="returnTo" value={returnTo} />
          <button type="submit" class={SECONDARY} data-agent-love-only="">
            {t('outfits.agent.LOVE_ONLY')}
          </button>
        </PostForm>
      )}
      {open && (item.reaction === 'proposed' || item.reaction === 'loved') && (
        <ChangeThis item={item} returnTo={returnTo} />
      )}
      {edit && (
        <a
          href={stylingUrl({ outfitId: item.id, picks: true, returnTo })}
          class={SECONDARY}
        >
          {t('outfits.EDIT')}
        </a>
      )}
      <NotForMe
        action={`${outfitUrl(item.id)}/dismiss`}
        returnTo={returnTo}
        reasons={OUTFIT_DISMISS_REASONS}
        crossed
        subject={item.name || t('UNTITLED_OUTFIT')}
      />
    </div>
  );
}

/** "Wool blazer ($280)", "Wool coat (looking for)": a piece to buy as the card's To buy line names it. */
function toBuyText(piece: AgentPiece): string {
  const name = pieceName(piece);
  const { listedPrice, currency } = piece;
  if (piece.lookingFor) return t('outfits.agent.TO_FIND', { name });
  return listedPrice && currency
    ? t('outfits.agent.TO_BUY_PRICED', {
        name,
        price: priceLabel(listedPrice, currency),
      })
    : name;
}

/** Where a piece to buy is decided: a looked-for one's options are its need's. */
function choiceUrl(piece: AgentPiece): string {
  return piece.optionsNeedId === null
    ? garmentUrl(piece.id, undefined)
    : needUrl(piece.optionsNeedId, undefined);
}

function PrimaryAction(props: {
  item: AgentOutfit;
  primary: Primary;
  returnTo: string;
}) {
  const { item, primary, returnTo } = props;
  switch (primary.kind) {
    case 'save':
    case LOVE_AND_CHOOSE:
      return (
        <PostForm
          action={`${outfitUrl(item.id)}/${primary.kind === 'save' ? 'love' : LOVE_AND_CHOOSE}`}
        >
          <input type="hidden" name="returnTo" value={returnTo} />
          <button
            type="submit"
            class="btn btn-primary btn-block"
            data-agent-primary={primary.kind}
          >
            {t(
              primary.kind === 'save'
                ? 'outfits.agent.SAVE'
                : 'outfits.agent.LOVE_AND_CHOOSE',
            )}
          </button>
        </PostForm>
      );
    case 'choose':
      return (
        <a
          href={choiceUrl(primary.piece)}
          class="btn btn-primary btn-block"
          data-agent-primary="choose"
        >
          {t('outfits.agent.CHOOSE_PIECES')}
        </a>
      );
    case 'waiting':
      return null;
    case 'replace':
    case 'alternatives':
      return (
        <a
          href={stylingUrl({ outfitId: item.id, picks: true, returnTo })}
          class="btn btn-primary btn-block"
          data-agent-primary={primary.kind}
        >
          {t('outfits.EDIT')}
        </a>
      );
  }
}

/**
 * "Change this" (#1395), opened in place like Not for me: the note (what to
 * change; required, the machine's `change` edge writes it), then Send. The
 * agent hears it through get_suggestion_feedback as `revise` with the note.
 */
function ChangeThis(props: { item: AgentOutfit; returnTo: string }) {
  const fieldId = `change-note-${props.item.id}`;
  return (
    <details class="group/change" data-change-this="">
      <summary class={SECONDARY}>{t('outfits.agent.CHANGE')}</summary>
      <PostForm
        action={`${outfitUrl(props.item.id)}/change`}
        class="flex flex-col gap-2 pt-2"
      >
        <input type="hidden" name="returnTo" value={props.returnTo} />
        <label for={fieldId} class="text-xs text-muted">
          {t('outfits.agent.CHANGE_LABEL')}
        </label>
        <textarea
          id={fieldId}
          name="note"
          rows={2}
          required
          maxlength={DECLINE_NOTE_MAX}
          class="textarea textarea-sm w-full"
        ></textarea>
        <button type="submit" class="btn btn-outline btn-sm self-start">
          {t('outfits.agent.CHANGE_SEND')}
        </button>
      </PostForm>
    </details>
  );
}

const pieceName = (piece: AgentPiece) =>
  piece.name ?? categoryLabel(piece.category);

/**
 * A piece's mark, none when it is owned: set aside, or to buy, which wears its price in
 * the mark's look when it has one; `label` is what the badge says.
 */
function pieceMark(piece: AgentPiece) {
  // The agent's cards are the owner's alone.
  const marks = garmentMarks(piece, { ownerView: true });
  const [first] = marks;
  if (first === undefined) return undefined;
  const { listedPrice, currency } = piece;
  const price =
    first === 'to-buy' && listedPrice && currency
      ? priceLabel(listedPrice, currency)
      : undefined;
  return { marks, price, label: price ?? markLabel(first) };
}

/**
 * One piece, big: its photo on the plinth colour (a tap opens the viewer,
 * which names it; the button's label does too). No name under it: the
 * card is the pieces. A marked piece wears its mark over its foot, the
 * link to its page: a piece to buy its price (or "To buy"; its page has
 * This one, Bought it and its need's options), a set-aside pick "Set
 * aside", an archived piece "Archived". "Unlocks N" is the need page's,
 * not read here (the session page reads no unlocks).
 */
function PieceTile(props: {
  piece: AgentPiece;
  viewerSet: string;
  eager: boolean;
}) {
  const { piece } = props;
  const name = pieceName(piece);
  const mark = pieceMark(piece);
  return (
    <li class="flex flex-col gap-1 min-w-0" data-piece={String(piece.id)}>
      {/* The badge sits outside the clipped photo frame, so its 44 px hit area is never cut off. */}
      <div class="relative">
        <div class="aspect-square overflow-hidden rounded-box bg-base-200 flex items-center justify-center p-1 sm:p-2">
          {piece.photo ? (
            <button
              type="button"
              class="size-full cursor-zoom-in"
              aria-label={enlargeLabel(name)}
              {...viewerTrigger(props.viewerSet, piece.photo)}
            >
              <img
                src={imageUrl(piece.photo, 'thumb')}
                alt=""
                class="size-full object-contain"
                width="200"
                height="200"
                loading={props.eager ? 'eager' : 'lazy'}
                decoding="async"
              />
            </button>
          ) : (
            <GarmentSilhouette
              category={piece.category}
              class="size-8 text-muted"
              strokeWidth="1.5"
            />
          )}
        </div>
        {mark && (
          // The piece's page (This one, Bought it, its need's options): the
          // badge is the link, its hit area a 44 px band centred on it (the
          // ::after, never clipped); the rest of the tile opens the viewer.
          <a
            href={`/wardrobe/${piece.id}`}
            class="absolute bottom-0.5 sm:bottom-1.5 left-1/2 -translate-x-1/2 flex after:absolute after:-inset-x-2 after:top-1/2 after:h-11 after:-translate-y-1/2"
            aria-label={t('outfits.agent.PIECE_LINK', {
              name,
              label: mark.label,
            })}
            data-piece-link=""
          >
            <GarmentMark
              marks={mark.marks}
              text={mark.price}
              class="sm:badge-sm"
            />
          </a>
        )}
      </div>
    </li>
  );
}

/**
 * "From Autumn office layers": the styling session the outfit came in
 * (#1359, plan section 8), linking to the session's page: the outfit page's.
 * Outfits are the owner's alone, so the page is theirs (no `?ownerId=`).
 */
export function SessionBadge({
  item,
}: {
  item: Pick<AgentOutfit, 'sessionId' | 'sessionTitle'>;
}) {
  if (item.sessionId === null || item.sessionTitle === null) return null;
  return (
    <a
      href={sessionUrl(item.sessionId, undefined)}
      class="link link-hover text-xs text-muted self-start break-words"
      data-outfit-session={String(item.sessionId)}
    >
      {t('outfits.agent.FROM_SESSION', { title: item.sessionTitle })}
    </a>
  );
}

/** The agent's outfits set aside, collapsed under one count: each with its reason and Undo. */
function SetAside({
  outfits,
  returnTo,
}: {
  outfits: readonly AgentOutfit[];
  returnTo: string;
}) {
  return (
    <details data-agent-set-aside="">
      <summary class="link link-hover text-sm text-muted flex min-h-11 items-center">
        {t('outfits.agent.SET_ASIDE_COUNT', { count: outfits.length })}
      </summary>
      <ul class="flex flex-col gap-1 pt-1">
        {outfits.map((item) => (
          <li
            class="flex items-center justify-between gap-2"
            data-agent-set-aside-outfit={String(item.id)}
          >
            <span class="text-sm min-w-0 truncate">
              {item.name || t('UNTITLED_OUTFIT')}
              {item.dismissedReason && (
                <span class="text-muted">
                  {' · '}
                  {reasonText(item.dismissedReason)}
                </span>
              )}
            </span>
            {/* Set aside with its session, or withdrawn by the agent: that
                session's or piece's Undo brings it back (reconsider refuses it). */}
            {!isNoSignal(item.dismissedReason) && (
              <UndoForm
                action={`${outfitUrl(item.id)}/undo`}
                returnTo={returnTo}
                ariaLabel={t('outfits.agent.UNDO_LABEL', {
                  name: item.name || t('UNTITLED_OUTFIT'),
                })}
              />
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}
