import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import {
  composeOutfitPreview,
  PREVIEW_MAX_PIECES,
  previewGrid,
} from './outfit-preview';

const swatch = (r: number, g: number, b: number, width = 400, height = 400) =>
  sharp({
    create: { width, height, channels: 3, background: { r, g, b } },
  })
    .webp({ lossless: true })
    .toBuffer();

describe('previewGrid', () => {
  it.each([
    [1, 1, 1],
    [2, 2, 1],
    [4, 2, 2],
    [5, 3, 2],
    [PREVIEW_MAX_PIECES, 3, 4],
  ])('%i pieces: %i columns, %i rows', (count, columns, rows) => {
    expect(previewGrid(count)).toEqual({ columns, rows });
  });
});

describe('composeOutfitPreview', () => {
  it('lays the pieces left to right, top to bottom, as WebP', async () => {
    const red = await swatch(255, 0, 0);
    const green = await swatch(0, 255, 0);
    const blue = await swatch(0, 0, 255);
    const out = await composeOutfitPreview([red, green, blue]);

    const { format, width, height } = await sharp(out).metadata();
    expect(format).toBe('webp');
    // Two columns, two rows of 300px cells and 12px gaps.
    expect([width, height]).toEqual([636, 636]);

    const { data, info } = await sharp(out)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const at = (x: number, y: number) => {
      const i = (y * info.width + x) * info.channels;
      return [data[i], data[i + 1], data[i + 2]];
    };
    // The WebP is lossy: read the dominant channel of each cell's centre.
    const dominant = ([r, g, b]: number[]) => {
      const named = [
        ['red', r > 200 && g < 80 && b < 80],
        ['green', g > 200 && r < 80 && b < 80],
        ['blue', b > 200 && r < 80 && g < 80],
      ] as const;
      return named.find(([, matches]) => matches)?.[0] ?? 'background';
    };
    expect(dominant(at(162, 162))).toBe('red');
    expect(dominant(at(474, 162))).toBe('green');
    expect(dominant(at(162, 474))).toBe('blue');
    expect(dominant(at(474, 474))).toBe('background');
  });

  it('keeps a wide piece whole inside its cell', async () => {
    const out = await composeOutfitPreview([await swatch(255, 0, 0, 400, 100)]);
    const { width, height } = await sharp(out).metadata();
    expect([width, height]).toEqual([324, 324]);
  });

  it.each([0, PREVIEW_MAX_PIECES + 1])('refuses %i pieces', async (count) => {
    await expect(
      composeOutfitPreview(
        Array.from({ length: count }, () => Buffer.alloc(0)),
      ),
    ).rejects.toThrow(RangeError);
  });
});
