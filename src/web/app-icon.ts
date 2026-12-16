import {
  HANGER_PATHS,
  PLUS_PATH,
  SPARKLES_PATH,
  SUN_PATH,
} from './layout/glyphs';

/**
 * Where the app icon's rasters live. ICON_NAME names the full-size one under
 * public/assets/ (1000 px, 45 KB for the default), used only where size pays:
 * Open Graph previews and the share-link watermark. Everything shown small
 * uses its PNG siblings: `<stem>-96.png`, `-192.png` and `-512.png` as drawn
 * (the manifest's `any` icons, so the install dialog's 48 px icons[0] and a
 * desktop window's; the apple-touch-icon), and `<stem>-maskable-192.png` and
 * `-512.png`, the same art inside the safe circle on a full-bleed ground
 * (the manifest's `maskable`, which an Android launcher crops to its own
 * shape: the drawn icon's rounded corners are transparent and would show).
 * `npm run generate:icons` writes them for the default icon; a custom
 * ICON_NAME must ship them alongside (README), or the boot stops
 * (appIconFiles).
 *
 * Used by src/web/shell/manifest.ts, src/web/layout/layout.tsx and
 * scripts/generate-icons.ts.
 */
export const APP_ICON_SIZES = [96, 192, 512] as const;
export const MASKABLE_ICON_SIZES = [192, 512] as const;

export type AppIconSize = (typeof APP_ICON_SIZES)[number];
export type MaskableIconSize = (typeof MASKABLE_ICON_SIZES)[number];

const stemOf = (iconName: string) => iconName.replace(/\.[^.]+$/, '');

/** The file name of ICON_NAME's square PNG at `size` px, under public/assets/. */
export function appIconFile(iconName: string, size: AppIconSize): string {
  return `${stemOf(iconName)}-${size}.png`;
}

/** The full-bleed (maskable) PNG of ICON_NAME at `size` px, under public/assets/. */
export function maskableIconFile(
  iconName: string,
  size: MaskableIconSize,
): string {
  return `${stemOf(iconName)}-maskable-${size}.png`;
}

/**
 * Every file under public/assets/ that ICON_NAME stands for: itself and its
 * PNG siblings. createApp refuses to boot when one is missing (#1413), so a
 * custom ICON_NAME without its siblings fails at the boot, not as 404s in
 * the install dialog and on the home screen.
 */
export function appIconFiles(iconName: string): string[] {
  return [
    iconName,
    ...APP_ICON_SIZES.map((size) => appIconFile(iconName, size)),
    ...MASKABLE_ICON_SIZES.map((size) => maskableIconFile(iconName, size)),
  ];
}

/**
 * The manifest's shortcuts' icons (#1398): each the dock tab's drawing it
 * opens, on the app icon's ground, so a long press on the home-screen icon
 * reads at a glance. The app's own art, not ICON_NAME's: a custom icon keeps
 * them. 96 px, the size Chrome asks a shortcut icon to be.
 */
export const SHORTCUT_ICON_NAMES = [
  'today',
  'wardrobe',
  'styling',
  'add',
] as const;
export type ShortcutIcon = (typeof SHORTCUT_ICON_NAMES)[number];

export const SHORTCUT_ICONS: Readonly<
  Record<ShortcutIcon, string | readonly string[]>
> = {
  today: SUN_PATH,
  wardrobe: HANGER_PATHS,
  styling: SPARKLES_PATH,
  add: PLUS_PATH,
};
export const SHORTCUT_ICON_SIZE = 96;

/** A shortcut icon's file name, under public/assets/. */
export function shortcutIconFile(name: ShortcutIcon): string {
  return `shortcut-${name}-${SHORTCUT_ICON_SIZE}.png`;
}
