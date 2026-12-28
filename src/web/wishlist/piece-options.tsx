import { Card } from '../card';
import { t } from '../i18n';
import { categoryLabel } from '../wardrobe/garment';
import { garmentUrl, needUrl } from '../wardrobe/urls';
import { isOpenPick, type Need } from './inbox';
import { FromAgent, NeedLink } from './suggestion-parts';
import { OtherOptions } from './suggestion-section';

/** What became of a piece the owner is looking for (#1535), from the needs that are for it. */
export type PieceNeed =
  /** Its standing need: open, or an option chosen and not bought yet. */
  | { kind: 'standing'; need: Need }
  /** Found: something was bought for it, which took its place in the outfits. */
  | { kind: 'found'; bought: NonNullable<Need['resolver']> };

/**
 * Where a looked-for piece stands, from every need that is for it: a
 * standing one first (at most one, createOptionGroup), else, once the piece
 * is `found`, the newest purchase that settled one. Undefined when nothing
 * is under way: a need set aside or withdrawn leaves the piece as it was.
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
  if (standing) return { kind: 'standing', need: standing };
  if (!found) return undefined;
  const bought = needs
    .map((need) => need.resolver)
    .findLast((resolver) => resolver?.status === 'closet');
  return bought ? { kind: 'found', bought } : undefined;
}

/**
 * A looked-for piece's part of its garment page: the products found for it
 * so far, with the way to its need, where the owner decides between them;
 * or, once one was bought, which garment that was.
 */
export function PieceOptions(props: {
  piece: PieceNeed;
  viewOwner: number | undefined;
}) {
  const { piece, viewOwner } = props;
  if (piece.kind === 'found') {
    const { bought } = piece;
    return (
      <Card as="section" variant="content" bodyClass="p-4 gap-2">
        <p data-piece-found={String(bought.id)}>
          {t('wishlist.FOUND_AS')}{' '}
          <a href={garmentUrl(bought.id, viewOwner)} class="link">
            {bought.name ?? categoryLabel(bought.category)}
          </a>
        </p>
      </Card>
    );
  }
  const { need } = piece;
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
