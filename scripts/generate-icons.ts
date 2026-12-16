import fs from 'fs';
import path from 'path';
import pngToIco from 'png-to-ico';
import sharp from 'sharp';
import {
  APP_ICON_SIZES,
  appIconFile,
  MASKABLE_ICON_SIZES,
  maskableIconFile,
  SHORTCUT_ICON_NAMES,
  SHORTCUT_ICON_SIZE,
  SHORTCUT_ICONS,
  shortcutIconFile,
} from '../src/web/app-icon';

// One-off asset step (`npm run generate:icons`), not part of `build`.
// Renders public/assets/icon.svg into the raster files the app serves:
//   public/assets/icon.png      1000x1000, the default ICON_NAME: Open Graph
//                               image and share-link watermark
//   public/assets/icon-{96,192,512}.png
//                               the manifest's `any` icons (the first is the
//                               one the install dialog shows) and the
//                               apple-touch-icon (192)
//   public/assets/icon-maskable-{192,512}.png
//                               the same art, shrunk into the safe zone on
//                               a full-bleed ground: the manifest's
//                               `maskable` icons
//   public/assets/shortcut-<name>-96.png
//                               the manifest's shortcuts' icons: each the
//                               dock tab's drawing (src/web/layout/glyphs.ts)
//   public/favicon.ico          16, 32 and 48 px frames
const ASSETS_DIR = path.join(__dirname, '..', 'public', 'assets');
const SVG_PATH = path.join(ASSETS_DIR, 'icon.svg');
const ICON_NAME = 'icon.png';
const ICO_PATH = path.join(__dirname, '..', 'public', 'favicon.ico');
const ICO_SIZES = [16, 32, 48];
// The icon's ground in icon.svg (its rect's fill): what fills the rounded
// corners of the maskable copies, and the shortcuts' ground.
const ICON_GROUND = '#222428';
const ICON_INK = '#ffffff';
// The maskable copies' art, as a share of the icon's side. A launcher may
// crop to any shape that keeps the centred circle of radius 40% (the W3C
// manifest's safe zone); icon.svg's hanger reaches 42% of the side from the
// centre (its bar's ends, which its square 80% box did not keep inside the
// circle, #1414), so 0.9 brings its farthest pixel to about 38%.
const MASKABLE_ART_SCALE = 0.9;

/**
 * A shortcut's drawing (24-unit outlines, as `Icon` draws them) centred on
 * the icon's ground, inside the central 60% so a launcher's round mask
 * leaves it whole.
 */
function shortcutSvg(paths: string | readonly string[]): Buffer {
  const outlines = (typeof paths === 'string' ? [paths] : paths)
    .map((d) => `<path d="${d}"/>`)
    .join('');
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${SHORTCUT_ICON_SIZE}" height="${SHORTCUT_ICON_SIZE}" viewBox="0 0 24 24">` +
      `<rect width="24" height="24" fill="${ICON_GROUND}"/>` +
      `<g transform="translate(5.4 5.4) scale(0.55)" fill="none" stroke="${ICON_INK}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${outlines}</g>` +
      `</svg>`,
  );
}

async function writePng(svg: Buffer, size: number, file: string) {
  const target = path.join(ASSETS_DIR, file);
  await sharp(svg).resize(size, size).png().toFile(target);
  console.log(`Wrote ${path.relative(process.cwd(), target)} (${size} px)`);
}

async function main() {
  const svg = fs.readFileSync(SVG_PATH);

  await writePng(svg, 1000, ICON_NAME);
  for (const size of APP_ICON_SIZES) {
    await writePng(svg, size, appIconFile(ICON_NAME, size));
  }
  for (const size of MASKABLE_ICON_SIZES) {
    const target = path.join(ASSETS_DIR, maskableIconFile(ICON_NAME, size));
    const art = Math.round(size * MASKABLE_ART_SCALE);
    const scaled = await sharp(svg)
      .resize(art, art)
      .flatten({ background: ICON_GROUND })
      .png()
      .toBuffer();
    await sharp({
      create: {
        width: size,
        height: size,
        channels: 3,
        background: ICON_GROUND,
      },
    })
      .composite([{ input: scaled, gravity: 'centre' }])
      .png()
      .toFile(target);
    console.log(`Wrote ${path.relative(process.cwd(), target)} (${size} px)`);
  }
  for (const name of SHORTCUT_ICON_NAMES) {
    await writePng(
      shortcutSvg(SHORTCUT_ICONS[name]),
      SHORTCUT_ICON_SIZE,
      shortcutIconFile(name),
    );
  }

  const frames = await Promise.all(
    ICO_SIZES.map((size) => sharp(svg).resize(size, size).png().toBuffer()),
  );
  fs.writeFileSync(ICO_PATH, await pngToIco(frames));
  console.log(
    `Wrote ${path.relative(process.cwd(), ICO_PATH)} (${ICO_SIZES.join(', ')} px)`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
