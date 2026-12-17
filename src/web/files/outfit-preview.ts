import sharp from 'sharp';
import { MAX_INPUT_PIXELS } from './photos';

/**
 * An outfit's preview for an agent (get_outfit_preview): its garments'
 * thumbs on one neutral canvas, rendered per call and never stored. The
 * canvas is a deterministic grid of fixed cells, so its size is bounded by
 * PREVIEW_MAX_PIECES whatever the outfit holds.
 */

/** Pieces drawn at most; the caller names the rest (an outfit holds 20 at most). */
export const PREVIEW_MAX_PIECES = 12;

const CELL_PX = 300;
const GAP_PX = 12;
const BACKGROUND = '#f2f1ee';
const QUALITY = 80;

/** Columns and rows for `count` pieces: one alone, two across up to four, else three across. */
export function previewGrid(count: number): { columns: number; rows: number } {
  let columns = 3;
  if (count <= 1) columns = 1;
  else if (count <= 4) columns = 2;
  return { columns, rows: Math.ceil(count / columns) };
}

/**
 * `thumbs` (400px WebP garment thumbs, already in the order the outfit
 * reads) laid left to right, top to bottom, each contained and centred in
 * its cell. Cutouts keep their transparency over the background.
 */
export async function composeOutfitPreview(
  thumbs: readonly Buffer[],
): Promise<Buffer> {
  if (thumbs.length === 0 || thumbs.length > PREVIEW_MAX_PIECES) {
    throw new RangeError(
      `An outfit preview draws 1 to ${PREVIEW_MAX_PIECES} pieces, not ${thumbs.length}`,
    );
  }
  const { columns, rows } = previewGrid(thumbs.length);
  const fitted = await Promise.all(
    thumbs.map((thumb) =>
      sharp(thumb, { limitInputPixels: MAX_INPUT_PIXELS })
        .resize(CELL_PX, CELL_PX, { fit: 'inside' })
        .toBuffer({ resolveWithObject: true }),
    ),
  );
  const cell = CELL_PX + GAP_PX;
  return sharp({
    create: {
      width: columns * cell + GAP_PX,
      height: rows * cell + GAP_PX,
      channels: 3,
      background: BACKGROUND,
    },
  })
    .composite(
      fitted.map(({ data, info }, index) => ({
        input: data,
        left:
          GAP_PX +
          (index % columns) * cell +
          Math.floor((CELL_PX - info.width) / 2),
        top:
          GAP_PX +
          Math.floor(index / columns) * cell +
          Math.floor((CELL_PX - info.height) / 2),
      })),
    )
    .webp({ quality: QUALITY })
    .toBuffer();
}
