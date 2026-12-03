import { describe, expect, it } from 'vitest';
import { blankPointer, EmulatedPointer, PointerGeometry, pointerOfCss } from './pointer';

/** RGBA pixels of a pointer image, all transparent but the ones given (index → alpha). */
function pixels(count: number, alphas: Record<number, number> = {}): Uint8ClampedArray {
  const p = new Uint8ClampedArray(count * 4);
  for (const [i, a] of Object.entries(alphas)) {
    p.set([255, 255, 255, a], Number(i) * 4);
  }
  return p;
}

describe('the hidden-pointer rule', () => {
  it("a pointer image whose most opaque pixel has alpha below 16 counts as hidden (GLFW 3.4's blank cursor: one pixel at alpha 1)", () => {
    expect(blankPointer(pixels(32 * 32, { 0: 1 }))).toBe(true);
    expect(blankPointer(pixels(32 * 32, { 5: 15, 900: 3 }))).toBe(true);
    expect(blankPointer(pixels(16 * 16))).toBe(true);
  });

  it('a pointer with a pixel at alpha 16 or more is shown', () => {
    expect(blankPointer(pixels(32 * 32, { 1023: 16 }))).toBe(false);
    expect(blankPointer(pixels(32 * 32, { 0: 255 }))).toBe(false);
  });

  it('the colour channels do not count, only alpha', () => {
    const p = new Uint8ClampedArray([255, 255, 255, 0, 0, 0, 0, 10]);
    expect(blankPointer(p)).toBe(true);
  });
});

describe("the VM's pointer, from the cursor IronRDP sets on its canvas", () => {
  it('none is hidden; default, or nothing set yet, is the arrow', () => {
    expect(pointerOfCss('none')).toEqual({ kind: 'hidden' });
    expect(pointerOfCss('default')).toEqual({ kind: 'arrow' });
    expect(pointerOfCss('')).toEqual({ kind: 'arrow' });
  });

  it('an image with its hot spot, as the browser reads the style back', () => {
    expect(pointerOfCss('url("data:image/png;base64,iVBORw0KGgo=") 3 7, default')).toEqual({
      kind: 'image',
      url: 'data:image/png;base64,iVBORw0KGgo=',
      x: 3,
      y: 7,
    });
    // As IronRDP writes it.
    expect(pointerOfCss('url(data:image/png;base64,AAAA) 0 12, default')).toEqual({
      kind: 'image',
      url: 'data:image/png;base64,AAAA',
      x: 0,
      y: 12,
    });
  });
});

describe('the emulated captured pointer: absolute moves from the mouse movement', () => {
  /** A 1920×1080 desktop shown at half size, 960×540 CSS pixels, at (100, 50) in the page. */
  const half: PointerGeometry = {
    desktop: { width: 1920, height: 1080 },
    shown: { left: 100, top: 50, width: 960, height: 540 },
  };

  it('starts where the real pointer was over the desktop, else in its middle', () => {
    expect(new EmulatedPointer(() => half).start({ x: 110, y: 60 })).toEqual({ x: 20, y: 20 });
    // On the toolbar, above the desktop.
    expect(new EmulatedPointer(() => half).start({ x: 500, y: 20 })).toEqual({ x: 960, y: 540 });
    expect(new EmulatedPointer(() => half).start(null)).toEqual({ x: 960, y: 540 });
  });

  it('moves as fast as the pointer moved over the desktop, and stays on it', () => {
    const p = new EmulatedPointer(() => half);
    p.start(null);
    expect(p.move(10, -5)).toEqual({ x: 980, y: 530 });
    expect(p.move(10_000, 10_000)).toEqual({ x: 1919, y: 1079 });
    expect(p.move(-10_000, -10_000)).toEqual({ x: 0, y: 0 });
  });

  it('keeps the fractions of a desktop shown larger than its pixels', () => {
    const big: PointerGeometry = {
      desktop: { width: 800, height: 600 },
      shown: { left: 0, top: 0, width: 1600, height: 1200 },
    };
    const p = new EmulatedPointer(() => big);
    p.start(null);
    expect(p.move(1, 0)).toEqual({ x: 400, y: 300 });
    expect(p.move(1, 0)).toEqual({ x: 401, y: 300 });
    expect(p.move(1, 1)).toEqual({ x: 401, y: 300 });
    expect(p.move(1, 1)).toEqual({ x: 402, y: 301 });
  });

  it('follows the VM when it moves the pointer itself (a game centring it): the next move goes on from there', () => {
    const p = new EmulatedPointer(() => half);
    p.start(null);
    p.move(300, 200);
    p.vmMoved(960, 540);
    expect(p.position).toEqual({ x: 960, y: 540 });
    expect(p.move(5, 0)).toEqual({ x: 970, y: 540 });
  });

  it('does nothing before the capture starts or after it stops, nor without a desktop', () => {
    const p = new EmulatedPointer(() => half);
    expect(p.move(5, 5)).toBeNull();
    p.vmMoved(10, 10);
    expect(p.position).toBeNull();
    p.start(null);
    p.stop();
    expect(p.move(5, 5)).toBeNull();
    expect(new EmulatedPointer(() => null).start(null)).toBeNull();
  });
});
