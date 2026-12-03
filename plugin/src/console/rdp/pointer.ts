/*
 * The remote desktop's pointer while the mouse is captured: the browser
 * hides its own, so the console draws the VM's (the image IronRDP puts on
 * its canvas as the CSS cursor) where the VM's pointer is.
 */

/**
 * Below this alpha everywhere, a pointer image counts as hidden. Over
 * Remote Desktop, GLFW 3.4 (Minecraft and many OpenGL and Vulkan games)
 * hides the cursor with an image whose one pixel has alpha 1, which the
 * VM sends as an ordinary pointer.
 */
export const HIDDEN_ALPHA = 16;

/** The pointer image (RGBA pixels) shows nothing. */
export function blankPointer(rgba: ArrayLike<number>): boolean {
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] >= HIDDEN_ALPHA) return false;
  return true;
}

/** The VM's pointer shape. */
export type PointerShape =
  | { kind: 'hidden' }
  | { kind: 'arrow' }
  | { kind: 'image'; url: string; x: number; y: number };

/**
 * The shape IronRDP shows, from the CSS cursor it sets on its canvas:
 * `none`, `default`, or `url(<data URL>) <hot spot x> <y>, default`.
 */
export function pointerOfCss(css: string): PointerShape {
  const v = css.trim();
  if (v === 'none') return { kind: 'hidden' };
  const m = /^url\(\s*(["']?)(.*?)\1\s*\)\s+(-?[\d.]+)\s+(-?[\d.]+)/.exec(v);
  if (m) return { kind: 'image', url: m[2], x: Number(m[3]), y: Number(m[4]) };
  return { kind: 'arrow' };
}

export interface Point {
  x: number;
  y: number;
}

/** The desktop in its own pixels, and where it is shown in the page (CSS pixels). */
export interface PointerGeometry {
  desktop: { width: number; height: number };
  shown: { left: number; top: number; width: number; height: number };
}

/**
 * A captured mouse without relative input: the console keeps the VM's
 * pointer position itself, moves it by the mouse's movement (as fast as
 * the pointer moved over the shown desktop) and sends it as absolute
 * positions; when the VM moves its pointer (a game centring it under its
 * camera), the next move goes on from there. Positions are desktop pixels.
 */
export class EmulatedPointer {
  /** Where the VM's pointer is, null while the mouse is not captured. */
  position: Point | null = null;

  /** The geometry of the moment: the desktop may change size, the page may scroll. */
  constructor(private readonly geometry: () => PointerGeometry | null) {}

  /**
   * The capture starts with the real pointer at `real` (page coordinates,
   * null when unknown): there if it was over the desktop, else in its
   * middle. The position to send; null without a desktop.
   */
  start(real: Point | null): Point | null {
    const g = this.geometry();
    if (!g) return null;
    const { desktop, shown } = g;
    const over =
      real &&
      real.x >= shown.left &&
      real.x < shown.left + shown.width &&
      real.y >= shown.top &&
      real.y < shown.top + shown.height;
    this.position = over
      ? {
          x: ((real.x - shown.left) * desktop.width) / shown.width,
          y: ((real.y - shown.top) * desktop.height) / shown.height,
        }
      : { x: desktop.width / 2, y: desktop.height / 2 };
    return this.sent(g);
  }

  /** The mouse moved by (dx, dy) CSS pixels: the position to send. */
  move(dx: number, dy: number): Point | null {
    const g = this.geometry();
    if (!this.position || !g) return null;
    const { desktop, shown } = g;
    this.position = {
      x: this.position.x + (dx * desktop.width) / shown.width,
      y: this.position.y + (dy * desktop.height) / shown.height,
    };
    return this.sent(g);
  }

  /** The VM moved its pointer. */
  vmMoved(x: number, y: number) {
    if (this.position) this.position = { x, y };
  }

  stop() {
    this.position = null;
  }

  /** The whole pixel the pointer is on, kept on the desktop (and the position with it). */
  private sent({ desktop }: PointerGeometry): Point {
    const p = this.position!;
    const x = Math.min(Math.max(p.x, 0), desktop.width - 1);
    const y = Math.min(Math.max(p.y, 0), desktop.height - 1);
    this.position = { x, y };
    return { x: Math.floor(x), y: Math.floor(y) };
  }
}

/** Whether a pointer image (a data URL) shows nothing, by the hidden-pointer rule; false when it cannot be read. */
export function pointerImageBlank(url: string): Promise<boolean> {
  return new Promise(resolve => {
    const img = new Image();
    img.onload = () => {
      try {
        const c = document.createElement('canvas');
        c.width = img.naturalWidth || 1;
        c.height = img.naturalHeight || 1;
        const cx = c.getContext('2d', { willReadFrequently: true });
        if (!cx) return resolve(false);
        cx.drawImage(img, 0, 0);
        resolve(blankPointer(cx.getImageData(0, 0, c.width, c.height).data));
      } catch {
        resolve(false);
      }
    };
    img.onerror = () => resolve(false);
    img.src = url;
  });
}
