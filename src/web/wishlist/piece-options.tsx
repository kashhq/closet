import { Card } from '../card';
import { t } from '../i18n';
import { categoryLabel } from '../wardrobe/garment';
import { garmentUrl, needUrl } from '../wardrobe/urls';
import { isOpenPick, type Need } from './inbox';
import { FromAgent, LookAgainForm, NeedLink } from './suggestion-parts';
import { OtherOptions } from './suggestion-section';

/** Where a piece the owner is looking for (#1535) stands, from the needs that are for it. */
export interface PieceNeed {
  /** Its standing need: open, or an option chosen and not bought yet. */
  standing: Need | undefined;
  /** Something was bought for it, which took its place in the outfits. */
  found: boolean;
  /** What that was; undefined once it is deleted. */
  bought: Need['resolver'] | undefined;
}

/**
 * Where a looked-for piece stands, from every need that is for it: the
 * standing one (at most one, createOptionGroup), and once the piece is
 * `found` the newest purchase that settled one. Undefined when nothing is
 * under way: a need set aside or withdrawn leaves the piece as it was.
 */
export function pieceNeedOf(
  needs: readonly Need[],
  found: boolean,
): PieceNeed | undefined {
  const standing = needs.find(
    (need) =>
      need.status === 'open' ||
      (need.status === 'resolved' && need.resolver?.status === 'wishlist'),
  );
  if (!standing && !found) return undefined;
  const bought = found
    ? needs
        .map((need) => need.resolver)
        .findLast((resolver) => resolver && resolver.status !== 'wishlist')
    : undefined;
  return { standing, found, bought };
}

/**
 * A looked-for piece's part of its garment page: once found, which garment
 * that was and the owner's way back; and the products found for it so far,
 * with the way to its need, where the owner decides between them.
 */
export function PieceOptions(props: {
  pieceId: number;
  piece: PieceNeed;
  isOwner: boolean;
  viewOwner: number | undefined;
}) {
  const { piece, viewOwner } = props;
  return (
    <>
      {piece.found && (
        <FoundPiece
          pieceId={props.pieceId}
          bought={piece.bought}
          isOwner={props.isOwner}
          viewOwner={viewOwner}
        />
      )}
      {piece.standing && (
        <StandingNeed need={piece.standing} viewOwner={viewOwner} />
      )}
    </>
  );
}

function FoundPiece(props: {
  pieceId: number;
  bought: PieceNeed['bought'];
  isOwner: boolean;
  viewOwner: number | undefined;
}) {
  const { bought } = props;
  return (
    <Card as="section" variant="content" bodyClass="p-4 gap-2">
      {bought ? (
        <p data-piece-found={String(bought.id)}>
          {t('wishlist.FOUND_AS')}{' '}
          <a href={garmentUrl(bought.id, props.viewOwner)} class="link">
            {bought.name ?? categoryLabel(bought.category)}
          </a>
        </p>
      ) : (
        <p data-piece-found="">{t('wishlist.FOUND_GONE')}</p>
      )}
      {props.isOwner && (
        <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
          <p class="text-sm text-muted">{t('wishlist.LOOK_AGAIN_HINT')}</p>
          <LookAgainForm
            pieceId={props.pieceId}
            returnTo={garmentUrl(props.pieceId, undefined)}
          />
        </div>
      )}
    </Card>
  );
}

function StandingNeed({
  need,
  viewOwner,
}: {
  need: Need;
  viewOwner: number | undefined;
}) {
  const options = need.picks.filter(isOpenPick);
  const compare = needUrl(need.id, viewOwner);
  return (
    <Card
      as="section"
      variant="content"
      bodyClass="p-4 gap-3"
      aria-label={t('wishlist.PIECE_OPTIONS')}
      data-piece-need={String(need.id)}
    >
      <div class="flex flex-wrap items-center gap-2">
        <FromAgent agent={need.agent} />
        {need.status === 'resolved' && (
          <span class="badge badge-soft badge-success">
            {t('agent.CHOSEN')}
          </span>
        )}
      </div>
      <NeedLink name={need.name} href={compare} />
      {options.length === 0 ? (
        <p class="text-sm text-muted">{t('wishlist.PIECE_NO_OPTIONS')}</p>
      ) : (
        <OtherOptions
          title={t('wishlist.PIECE_OPTIONS')}
          picks={options}
          compare={compare}
          viewOwner={viewOwner}
        />
      )}
    </Card>
  );
}
