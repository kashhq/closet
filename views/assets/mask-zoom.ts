/**
 * Zoom and pan for the mask editor's canvas (page/mask-editor.ts). The
 * canvas keeps its pixels and only its CSS width changes, inside its
 * scrolling wrapper, whose height is held at the unzoomed one so the sheet
 * does not grow; panning is the wrapper's scroll position, so a wheel or a
 * trackpad scrolls it natively.
 */

export interface Point {
  x: number;
  y: number;
}

const MAX_ZOOM = 6;
// The buttons' stops; a pinch stops anywhere between 1 and MAX_ZOOM.
const STOPS = [1, 1.5, 2, 3, 4, MAX_ZOOM];

export function createZoom(
  canvas: HTMLCanvasElement,
  zoomIn: HTMLButtonElement,
  zoomOut: HTMLButtonElement,
) {
  const wrapper = canvas.parentElement!;
  let level = 1;
  // The canvas's width as the page lays it out, read on leaving 1x.
  let fitted = 0;

  const syncButtons = () => {
    const ends: [HTMLButtonElement, boolean, HTMLButtonElement][] = [
      [zoomIn, level >= MAX_ZOOM, zoomOut],
      [zoomOut, level <= 1, zoomIn],
    ];
    // Enabled first, so the focus has somewhere to go.
    for (const [button, atEnd] of ends) if (!atEnd) button.disabled = false;
    for (const [button, atEnd, other] of ends) {
      if (!atEnd) continue;
      // A disabled button drops the focus to the body, outside the dialog.
      if (document.activeElement === button) other.focus();
      button.disabled = true;
    }
  };

  const unzoom = () => {
    level = 1;
    canvas.style.width = '';
    canvas.style.maxWidth = '';
    wrapper.style.height = '';
  };

  /** The point of the canvas, as fractions of it, under a screen point. */
  const fractionAt = ({ x, y }: Point): Point => {
    const box = canvas.getBoundingClientRect();
    return { x: (x - box.left) / box.width, y: (y - box.top) / box.height };
  };

  /** Zooms to `next`, then scrolls `fraction` of the canvas under `at`. */
  const zoomTo = (next: number, fraction: Point, at: Point) => {
    const target = Math.min(MAX_ZOOM, Math.max(1, next));
    if (target === 1) unzoom();
    else {
      if (level === 1) {
        fitted = canvas.offsetWidth;
        wrapper.style.height = `${wrapper.offsetHeight}px`;
        canvas.style.maxWidth = 'none';
      }
      level = target;
      canvas.style.width = `${fitted * level}px`;
    }
    // At 1x too: a short screen (a turned phone) shrinks the wrapper.
    const box = canvas.getBoundingClientRect();
    wrapper.scrollLeft += box.left + fraction.x * box.width - at.x;
    wrapper.scrollTop += box.top + fraction.y * box.height - at.y;
    syncButtons();
  };

  const middle = (): Point => {
    const box = wrapper.getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  };

  /** One button press, about the middle of what is shown. */
  const step = (direction: 'in' | 'out') => {
    const next =
      direction === 'in'
        ? STOPS.find((stop) => stop > level + 0.01)
        : STOPS.findLast((stop) => stop < level - 0.01);
    if (next !== undefined) zoomTo(next, fractionAt(middle()), middle());
  };

  return {
    level: () => level,
    fractionAt,
    zoomTo,
    step,
    reset: () => {
      unzoom();
      syncButtons();
    },
    /** Measures again after the window changed (a turned phone). */
    refit: () => {
      if (level === 1) return;
      const kept = level;
      const centre = fractionAt(middle());
      unzoom();
      zoomTo(kept, centre, middle());
    },
  };
}
